//! Host-native execution with explicit Pi file-tool mapping and per-platform
//! Graph workspaces. macOS/Linux enforce filesystem boundaries; Windows runs
//! ordinary host processes (no per-agent sandbox). Bash keeps Pi's semantics.
use crate::engine::PiRole;
#[cfg(any(not(feature = "fixture"), test))]
use std::{sync::Arc, thread};
use std::{
    cell::RefCell,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

static RUNTIME: OnceLock<Mutex<Option<crate::native_runtime_storage::NativeRuntime>>> =
    OnceLock::new();
// One verified lease per backend, never replaced before shutdown. A real
// launch can prime that lease while background cache seeding is queued.
static RUNTIME_PRIMED: std::sync::Once = std::sync::Once::new();
static RUNTIME_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub(crate) fn begin_shutdown() {
    RUNTIME_SHUTTING_DOWN.store(true, Ordering::SeqCst);
}

pub(crate) fn shutdown_runtime() {
    begin_shutdown();
    if let Some(cache) = RUNTIME.get() {
        if let Err(error) = crate::native_runtime_storage::release(cache) {
            eprintln!("[Pi^n] Native runtime cleanup deferred: {error}");
        }
    }
}
#[cfg(not(feature = "fixture"))]
static RUNTIME_PREWARM: RuntimePrewarm = RuntimePrewarm::new();

#[cfg(not(feature = "fixture"))]
pub(crate) fn cancel_graph_prewarm() {
    RUNTIME_PREWARM.cancel();
    crate::engine::prewarm::imports::SDK.wake();
}

/// Prepare Graph's shared, verified engine copy before a Planner needs it.
/// No project snapshots, sessions, tools or model calls are started here.
#[cfg(not(feature = "fixture"))]
pub(crate) fn warm_graph_runtime(repository: PathBuf) {
    if repository.as_os_str().is_empty() {
        return;
    }
    crate::engine::with_compile_prewarm(|| {
        RUNTIME_PREWARM.schedule(move |cancelled| {
            use crate::engine::prewarm::imports::SDK;
            let stopping = || cancelled.load(Ordering::Acquire)
                || RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) || RUNTIME_PRIMED.is_completed();
            // Defer even the copy until roles have had first use of the CPU,
            // but never reserve SDK capacity while waiting for another
            // backend's filesystem lock or copying the installation.
            let Some(start) = SDK.seed("GraphCopy", stopping) else { return Ok(()) };
            drop(start);
            crate::workspace::validate_binding(&repository)?;
            require_graph_execution()?;
            if stopping() { return Ok(()) }
            with_verified_runtime(|_| ())?;
            // Neither RUNTIME nor the filesystem lock is held while queued.
            // A foreground caller can prime the same verified copy first.
            let Some(_import) = SDK.seed("GraphRuntime", stopping) else { return Ok(()) };
            with_verified_runtime(|root| {
                if !stopping() { prime_once(root); }
            })
        });
    });
}

#[cfg(any(not(feature = "fixture"), test))]
struct RuntimePrewarm(Mutex<Option<Arc<AtomicBool>>>);

#[cfg(any(not(feature = "fixture"), test))]
impl RuntimePrewarm {
    const fn new() -> Self { Self(Mutex::new(None)) }

    // Cancel queued work only. A real Graph owns its own demand and the
    // verified lease belongs to the backend, not this scheduling token.
    #[cfg(not(feature = "fixture"))]
    fn cancel(&self) {
        if let Some(cancelled) = self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            cancelled.store(true, Ordering::Release);
        }
    }

    fn schedule(
        &'static self,
        prepare: impl FnOnce(&AtomicBool) -> Result<(), String> + Send + 'static,
    ) -> Option<thread::JoinHandle<()>> {
        let cancelled = {
            let mut active = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if active.is_some() { return None; }
            active.insert(Arc::new(AtomicBool::new(false))).clone()
        };
        Some(thread::spawn(move || {
            if let Err(error) = prepare(&cancelled) {
                // A previous generation must not clear a new one after
                // Compile is hidden and immediately enabled again.
                let mut active = self.0.lock().unwrap_or_else(|e| e.into_inner());
                if active.as_ref().is_some_and(|token| Arc::ptr_eq(token, &cancelled)) {
                    *active = None;
                    drop(active);
                    eprintln!("[Pi^n] Graph runtime prewarm unavailable: {error}");
                }
            }
        }))
    }
}

pub fn require_graph_execution() -> Result<(), String> {
    #[cfg(windows)]
    {
        // Windows deliberately uses the caller's ordinary host permissions.
        // Independent Git repositories isolate snapshots, not filesystem access.
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        crate::linux_sandbox::require_supported()
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        if !crate::sandbox::supported() {
            return Err("Native Graph execution requires macOS sandbox-exec".into());
        }
        Ok(())
    }
}

struct RuntimeKeySession {
    child: Child,
    tree: crate::process_control::ProcessTree,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr_thread: Option<std::thread::JoinHandle<String>>,
    root_key: String,
}

impl RuntimeKeySession {
    fn start(installation: &Path, parent: &Path) -> Result<Self, String> {
        let mut command = Command::new(trusted_node()?);
        command
            .arg(host_path(
                &installation.join("scripts/prepare-native-runtime.mjs"),
            ))
            .arg("--cache-key-session")
            .env("PI_N_NATIVE_RUNTIME_PARENT", host_path(parent))
            .env_remove("PI_N_NATIVE_RUNTIME_DIR")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        bind_trusted_git(&mut command)?;
        crate::process_control::configure_command(&mut command);
        let (mut child, tree) = crate::process_control::with_owner("native-runtime", || {
            let mut child = crate::process_control::spawn_child(&mut command).map_err(|error| {
                format!("Cannot start native runtime preparation with Node: {error}")
            })?;
            let tree = crate::process_control::track(&child).inspect_err(|_error| {
                let _ = child.kill();
                let _ = child.wait();
            })?;
            if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
                tree.terminate();
            }
            Ok::<_, String>((child, tree))
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or("Native runtime session stdin unavailable")?;
        let stdout = BufReader::new(
            child
                .stdout
                .take()
                .ok_or("Native runtime session stdout unavailable")?,
        );
        let stderr_thread = child.stderr.take().map(|stderr| {
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = stderr.take(64 * 1024).read_to_string(&mut text);
                text
            })
        });
        let mut session = Self {
            child,
            tree,
            stdin: Some(stdin),
            stdout,
            stderr_thread,
            root_key: String::new(),
        };
        session.root_key = session.read_key_reply()?;
        Ok(session)
    }

    fn read_key_reply(&mut self) -> Result<String, String> {
        let mut line = String::new();
        let bytes = self
            .stdout
            .read_line(&mut line)
            .map_err(|error| error.to_string())?;
        if bytes == 0 {
            let status = self
                .child
                .wait()
                .map(|status| status.to_string())
                .unwrap_or_else(|_| "unknown".into());
            let detail = self
                .stderr_thread
                .take()
                .and_then(|handle| handle.join().ok())
                .map(|text| text.trim().to_owned())
                .unwrap_or_default();
            return Err(format!(
                "Cannot prepare native Pi runtime (exit {status}): {detail}"
            ));
        }
        let value: serde_json::Value = serde_json::from_str(line.trim())
            .map_err(|error| format!("Invalid native runtime session reply: {error}"))?;
        if value["ok"].as_bool() == Some(true) {
            value["key"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| "Missing native runtime cache key".into())
        } else {
            Err(value["error"]
                .as_str()
                .unwrap_or("Native runtime verification failed")
                .to_owned())
        }
    }

    fn verify(&mut self, directory: &Path) -> Result<String, String> {
        if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
            return Err("Backend is shutting down".into());
        }
        let payload = serde_json::json!({ "verify": host_path(directory) }).to_string();
        let stdin = self
            .stdin
            .as_mut()
            .ok_or("Native runtime session closed")?;
        writeln!(stdin, "{payload}").map_err(|error| error.to_string())?;
        stdin.flush().map_err(|error| error.to_string())?;
        self.read_key_reply()
    }
}

impl Drop for RuntimeKeySession {
    fn drop(&mut self) {
        self.stdin.take();
        if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
            self.tree.terminate();
        }
        let _ = self.child.wait();
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }
}

pub(crate) fn prepared_runtime() -> Result<PathBuf, String> {
    with_verified_runtime(|root| {
        if !RUNTIME_PRIMED.is_completed() {
            #[cfg(not(feature = "fixture"))]
            let _startup = crate::engine::prewarm::imports::SDK.foreground();
            prime_once(root);
        }
        root.to_owned()
    })
}

// Only the verified lease is required. A failed or timed-out cache seed
// must neither invalidate it nor be retried on each actual Graph launch.
fn prime_once(root: &Path) {
    RUNTIME_PRIMED.call_once(|| {
        if let Err(error) = prime_runtime_cache(root) {
            eprintln!("[Pi^n] Native runtime cache preparation unavailable: {error}");
        }
        eprintln!("[Pi^n] Shared Graph runtime ready: {}", host_path(root).display());
    });
}

fn with_verified_runtime<T>(use_runtime: impl FnOnce(&Path) -> T) -> Result<T, String> {
    let mut cached = RUNTIME
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())?;
    if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
        return Err("Backend is shutting down".into());
    }
    if let Some(runtime) = &*cached {
        // A live Graph may still hold this lease. Do not replace its files
        // or hand an old SDK/extension set to a new task after an upgrade.
        let inputs = crate::pi_extensions::runtime_inputs;
        if inputs(&installation_root()).map_err(|e| e.to_string())?
            != inputs(&runtime.directory).map_err(|e| e.to_string())?
        {
            return Err("Pi runtime changed; restart Piⁿ before launching another Graph".into());
        }
        return Ok(use_runtime(&runtime.directory));
    }
    let installation = installation_root()
        .canonicalize()
        .map_err(|error| format!("Cannot resolve Pi^n installation root: {error}"))?;
    let runtime_parent = crate::workspace::native_runtime_parent();
    let session = RuntimeKeySession::start(&installation, &runtime_parent)?;
    let key = session.root_key.clone();
    let session = RefCell::new(session);
    let runtime = crate::native_runtime_storage::get_or_prepare_verified(
        &runtime_parent,
        key.trim(),
        || RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst),
        |destination| {
            let output = run_runtime_preparation(&installation, &runtime_parent, destination)?;
            let returned = PathBuf::from(output.trim())
                .canonicalize()
                .map_err(|error| error.to_string())?;
            if !crate::path_identity::same_path(&returned, destination) {
                return Err("Native runtime preparation returned a different destination".into());
            }
            Ok(())
        },
        |directory| match session.borrow_mut().verify(directory) {
            Ok(actual) => Ok(actual.trim() == key.trim()),
            Err(error) => {
                eprintln!("[Pi^n] Native runtime verification failed: {error}");
                Ok(false)
            }
        },
    )?;
    drop(session);
    Ok(use_runtime(&cached.insert(runtime).directory))
}

fn prime_runtime_cache(engine: &Path) -> Result<(), String> {
    let mut command = Command::new(trusted_node()?);
    // Like a spare, the cache writer belongs to this installation, not
    // the session or execution contract of a parent Pi process.
    crate::engine::bind_session_environment(&mut command, &[]);
    command
        .arg(host_path(&engine.join("engine/entrypoint.mjs")))
        .arg("--pi-n-prepare-runtime-cache")
        .current_dir(host_path(engine))
        .env("PI_CODING_AGENT_DIR", host_path(&agent_dir()?));
    clear_git_environment(&mut command);
    bind_trusted_git(&mut command)?;
    bind_baseline_context(&mut command);
    bind_runtime_cache(&mut command, engine);
    run_cache_writer(command, Duration::from_secs(30))
}

fn run_cache_writer(command: Command, timeout: Duration) -> Result<(), String> {
    if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
        return Err("Backend is shutting down".into());
    }
    // Only the host's cache writer is a disposable probe. Bound both the
    // process tree and inherited pipes while holding RUNTIME and SDK capacity.
    crate::process_control::with_owner("native-runtime", || {
        crate::environment::controlled_probe_output(command, Instant::now() + timeout).map(|_| ())
    })
}

fn bind_runtime_cache(command: &mut Command, engine: &Path) {
    command.env(
        "PI_N_RUNTIME_CACHE_DIR",
        host_path(&engine.join(".pi-n-runtime-cache")),
    );
}

fn run_runtime_preparation(
    installation: &Path,
    parent: &Path,
    destination: &Path,
) -> Result<String, String> {
    let mut command = Command::new(trusted_node()?);
    command
        .arg(host_path(
            &installation.join("scripts/prepare-native-runtime.mjs"),
        ))
        .env("PI_N_NATIVE_RUNTIME_PARENT", host_path(parent))
        .env("PI_N_NATIVE_RUNTIME_DIR", host_path(destination))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    bind_trusted_git(&mut command)?;
    crate::process_control::configure_command(&mut command);
    // Shared preparation is backend-owned, not cancelled with one particular
    // Run. Track its copier/Git descendants so exit cannot leave them writing.
    let output = crate::process_control::with_owner("native-runtime", || {
        let mut child = crate::process_control::spawn_child(&mut command).map_err(|error| {
            format!("Cannot start native runtime preparation with Node: {error}")
        })?;
        let tree = crate::process_control::track(&child).inspect_err(|_error| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        if RUNTIME_SHUTTING_DOWN.load(Ordering::SeqCst) {
            tree.terminate();
        }
        child.wait_with_output().map_err(|error| error.to_string())
    })?;
    if !output.status.success() {
        return Err(format!(
            "Cannot prepare native Pi runtime (exit {}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    String::from_utf8(output.stdout).map_err(|error| error.to_string())
}

fn non_empty_env_path(name: &str) -> Option<PathBuf> {
    environment_path(name).filter(|path| !path.to_string_lossy().trim().is_empty())
}

fn installation_root_for(
    override_root: Option<&Path>,
    executable: Option<&Path>,
    source_root: &Path,
) -> PathBuf {
    // Desktop sidecars resolve bundled engine/, pi/, dist/, and scripts/ from
    // an explicit resource root when executables and resources are not siblings.
    if let Some(root) = override_root.filter(|path| !path.to_string_lossy().trim().is_empty()) {
        return root.to_path_buf();
    }
    // Distributions are relocatable; never use the CI checkout embedded by Cargo
    // when the executable has its own runtime alongside it. Dev/test binaries
    // under backend/target still use the source checkout.
    if let Some(parent) = executable.and_then(Path::parent) {
        if parent.join("engine/entrypoint.mjs").is_file() {
            return parent.to_path_buf();
        }
    }
    source_root.to_path_buf()
}

pub fn installation_root() -> PathBuf {
    let override_root = non_empty_env_path("PI_N_INSTALLATION_ROOT");
    installation_root_for(
        override_root.as_deref(),
        std::env::current_exe().ok().as_deref(),
        &Path::new(env!("CARGO_MANIFEST_DIR")).join(".."),
    )
}

pub(crate) use pi_n_host::paths::host_path;
use pi_n_host::paths::normalize_windows_path;
#[cfg(windows)]
pub(crate) use pi_n_host::paths::msys_drive_path;

/// Normalize a configured environment path from Git Bash/MSYS spelling on
/// Windows (`/c/Users/...`, `/cygdrive/c/...`) and expand a leading `~`.
pub(crate) fn environment_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(|value| normalize_windows_path(expand_home_path(PathBuf::from(value))))
}

/// Windows prefers USERPROFILE; Git Bash commonly exports a POSIX HOME that
/// native Win32 path handling must not treat as a current-drive path.
pub(crate) fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let value = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let value = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    value.map(|value| normalize_windows_path(expand_home_path(PathBuf::from(value))))
}

pub(crate) fn expand_home_path(path: PathBuf) -> PathBuf {
    let Some(home) = home_dir_for_expansion() else {
        return path;
    };
    if let Ok(rest) = path.strip_prefix("~") {
        return home.join(rest);
    }
    path
}

fn home_dir_for_expansion() -> Option<PathBuf> {
    #[cfg(windows)]
    let value = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let value = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    value.map(|value| normalize_windows_path(PathBuf::from(value)))
}

/// Bind temporary files to the session for private execution processes. Source
/// Node Agents skip this so their Bash inherits the host's temporary directories.
pub(crate) fn bind_process_paths(command: &mut Command, temp: &Path) {
    if !temp.as_os_str().is_empty() {
        let _ = fs::create_dir_all(temp);
    }
    let temp = host_path(temp);
    command
        .env("TMPDIR", &temp)
        .env("TMP", &temp)
        .env("TEMP", &temp)
        .env("XDG_RUNTIME_DIR", &temp);
}

pub(crate) fn clear_git_environment(command: &mut Command) {
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CEILING_DIRECTORIES",
    ] {
        command.env_remove(key);
    }
}

pub(crate) fn bind_workspace_state(command: &mut Command, workspace: &Path) -> Result<(), String> {
    let state = crate::workspace_state::prepare(workspace)?;
    let home = state.join(".agent-home");
    if let Some(user_home) = home_dir() {
        command.env(
            "PI_N_UPSTREAM_PI_MODELS",
            host_path(&user_home.join(".pi/agent/models.json")),
        );
    }
    crate::path_safety::real_child_path(&state, &home, false)?;
    fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    if let Some(directory) = environment_path("PI_N_GLOBAL_PI_AGENT_DIR")
        .or_else(|| home_dir().map(|home| home.join(".pi/agent")))
    {
        command.env("PI_N_GLOBAL_PI_AGENT_DIR", host_path(&directory));
    }
    for (key, value) in workspace_environment(workspace)? {
        command.env(key, value);
    }
    Ok(())
}

fn env_var_non_empty(name: &str) -> bool {
    if cfg!(windows) {
        std::env::vars_os().any(|(key, value)| {
            key.to_string_lossy().eq_ignore_ascii_case(name)
                && !value.to_string_lossy().trim().is_empty()
        })
    } else {
        std::env::var_os(name).is_some_and(|value| !value.to_string_lossy().trim().is_empty())
    }
}

/// Resolve existing host Rust toolchain directories (`RUSTUP_HOME`, `CARGO_HOME`)
/// before private-HOME redirection replaces `HOME`/`USERPROFILE`.
///
/// Respects any explicit host `RUSTUP_HOME`/`CARGO_HOME` environment override
/// (which ambient inheritance already carries) and skips directories that do not
/// exist or fall inside `excluded_root`.
pub(crate) fn host_rust_toolchain_variables(
    excluded_root: Option<&Path>,
) -> Vec<(&'static str, PathBuf)> {
    let home = home_dir();
    host_rust_toolchain_variables_for(home.as_deref(), env_var_non_empty, excluded_root)
}

fn host_rust_toolchain_variables_for(
    home: Option<&Path>,
    has_env: impl Fn(&str) -> bool,
    excluded_root: Option<&Path>,
) -> Vec<(&'static str, PathBuf)> {
    let Some(home) = home.filter(|path| path.is_absolute()) else {
        return Vec::new();
    };
    let mut resolved = Vec::new();
    for (key, subdir) in [("RUSTUP_HOME", ".rustup"), ("CARGO_HOME", ".cargo")] {
        if has_env(key) {
            continue;
        }
        let candidate = home.join(subdir);
        if !candidate.is_dir() {
            continue;
        }
        if let Some(root) = excluded_root {
            if crate::workspace::scope_contains(&candidate, root)
                || candidate
                    .canonicalize()
                    .ok()
                    .is_some_and(|real| crate::workspace::scope_contains(&real, root))
            {
                continue;
            }
        }
        resolved.push((key, host_path(&candidate)));
    }
    resolved
}

/// Resolve an existing host Playwright browser cache directory
/// (`PLAYWRIGHT_BROWSERS_PATH`) before private-HOME redirection replaces
/// `HOME`/`USERPROFILE`/`XDG_CACHE_HOME`/`LOCALAPPDATA`.
///
/// Respects any explicit host `PLAYWRIGHT_BROWSERS_PATH` environment override
/// (which ambient inheritance already carries) and skips directories that do
/// not exist or fall inside `excluded_root`.
pub(crate) fn host_playwright_browsers_variable(
    excluded_root: Option<&Path>,
) -> Option<(&'static str, PathBuf)> {
    let home = home_dir();
    let cache_override = if cfg!(target_os = "macos") {
        None
    } else if cfg!(windows) {
        environment_path("LOCALAPPDATA")
    } else {
        environment_path("XDG_CACHE_HOME")
    };
    host_playwright_browsers_variable_for(
        home.as_deref(),
        cache_override.as_deref(),
        env_var_non_empty,
        excluded_root,
    )
}

fn host_playwright_browsers_variable_for(
    home: Option<&Path>,
    cache_override: Option<&Path>,
    has_env: impl Fn(&str) -> bool,
    excluded_root: Option<&Path>,
) -> Option<(&'static str, PathBuf)> {
    if has_env("PLAYWRIGHT_BROWSERS_PATH") {
        return None;
    }
    let candidate = if cfg!(target_os = "macos") {
        home.filter(|path| path.is_absolute())?
            .join("Library/Caches/ms-playwright")
    } else if cfg!(windows) {
        let base = cache_override
            .filter(|path| path.is_absolute())
            .map(Path::to_path_buf)
            .or_else(|| {
                home.filter(|path| path.is_absolute())
                    .map(|h| h.join("AppData/Local"))
            })?;
        base.join("ms-playwright")
    } else {
        let base = cache_override
            .filter(|path| path.is_absolute())
            .map(Path::to_path_buf)
            .or_else(|| {
                home.filter(|path| path.is_absolute())
                    .map(|h| h.join(".cache"))
            })?;
        base.join("ms-playwright")
    };
    if !candidate.is_dir() {
        return None;
    }
    if let Some(root) = excluded_root {
        if crate::workspace::scope_contains(&candidate, root)
            || candidate
                .canonicalize()
                .ok()
                .is_some_and(|real| crate::workspace::scope_contains(&real, root))
        {
            return None;
        }
    }
    Some(("PLAYWRIGHT_BROWSERS_PATH", host_path(&candidate)))
}

pub(crate) fn workspace_environment(
    workspace: &Path,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let state = crate::workspace_state::process_root(workspace)?;
    let home = state.join(".agent-home");
    let mut bindings = std::collections::BTreeMap::new();
    for (key, path) in [
        ("GIT_CONFIG_GLOBAL", state.join(".git-config/global")),
        (
            "GIT_CEILING_DIRECTORIES",
            workspace
                .parent()
                .ok_or("Missing project parent")?
                .to_path_buf(),
        ),
        ("HOME", home.clone()),
        ("USERPROFILE", home.clone()),
        ("APPDATA", home.join("AppData/Roaming")),
        ("LOCALAPPDATA", home.join("AppData/Local")),
        ("XDG_CONFIG_HOME", home.join(".config")),
        ("XDG_DATA_HOME", home.join(".local/share")),
        ("XDG_CACHE_HOME", state.join(".runtime-cache/xdg")),
        ("npm_config_cache", state.join(".runtime-cache/npm")),
        ("PIP_CACHE_DIR", state.join(".runtime-cache/pip")),
        ("CONDA_ENVS_PATH", state.join(".environments")),
        ("CONDA_PKGS_DIRS", state.join(".runtime-cache/conda")),
    ] {
        bindings.insert(
            key.to_string(),
            host_path(&path).to_string_lossy().into_owned(),
        );
    }
    for (key, path) in host_rust_toolchain_variables(Some(workspace)) {
        bindings.insert(key.to_string(), path.to_string_lossy().into_owned());
    }
    if let Some((key, path)) = host_playwright_browsers_variable(Some(workspace)) {
        bindings.insert(key.to_string(), path.to_string_lossy().into_owned());
    }
    Ok(bindings)
}

fn is_managed_worktrees_or_workspaces_bucket(path: &Path) -> bool {
    crate::workspace_state::is_managed_worktrees_bucket(path)
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                if cfg!(windows)
                    || (cfg!(target_os = "macos")
                        && crate::path_identity::case_insensitive_volume(path))
                {
                    name.eq_ignore_ascii_case(".pi-n-workspaces")
                } else {
                    name == ".pi-n-workspaces"
                }
            })
}

pub fn validate_workspace(role: PiRole, repository: &Path, cwd: &Path) -> Result<(), String> {
    crate::workspace::validate_binding(repository)?;
    if let Some(bucket) = cwd
        .parent()
        .and_then(Path::parent)
        .filter(|root| is_managed_worktrees_or_workspaces_bucket(root))
    {
        crate::path_safety::real_child_path(bucket, cwd, false)?;
    }
    let repository = crate::path_identity::actual_path(repository).map_err(|e| e.to_string())?;
    let cwd = crate::path_identity::actual_path(cwd)
        .map_err(|e| format!("Invalid execution directory: {e}"))?;
    crate::path_identity::ensure_windows_path(&repository, "Source repository")?;
    crate::path_identity::ensure_windows_path(&cwd, "Execution workspace")?;
    let data = crate::workspace::data_root();
    if data.exists() && crate::workspace::scope_contains(&data, &repository) {
        return Err("Runtime data is inside the source project; configure an external PI_N_DATA_DIR before launching an agent (existing data is not migrated or deleted)".into());
    }
    #[cfg(unix)]
    if repository.to_str().is_none() || cwd.to_str().is_none() {
        return Err("Source and execution paths must be valid UTF-8 for model path mapping".into());
    }
    if !crate::path_identity::same_path(&cwd, &repository) {
        if role == PiRole::Planner {
            return Err("Planner requires the source project workspace".into());
        }
        if cwd.starts_with(&repository) || repository.starts_with(&cwd) {
            return Err("Graph workspace must not overlap the source directory".into());
        }
        if !crate::workspace::has_private_git(&cwd) {
            return Err("Graph requires a private Git repository".into());
        }
        // A linked/worktree project Git may live under the slot's external
        // process root; validate_ready below still requires that exact binding.
        if cwd.join(".git").exists() {
            let git = crate::path_identity::actual_path(&cwd.join(".git"))
                .map_err(|e| e.to_string())?;
            let state = crate::workspace_state::process_root(&cwd)?;
            if !crate::workspace::scope_contains(&git, &cwd)
                && !crate::workspace::scope_contains(&git, &state)
            {
                return Err("Graph requires a private Git repository".into());
            }
        }
        crate::workspace_view::validate_ready(&cwd, &repository)?;
        require_graph_execution()?;
    }
    if !cfg!(target_os = "macos")
        && !cfg!(target_os = "windows")
        && !cfg!(target_os = "linux")
        && cwd != repository
    {
        return Err("Private Graph workspaces are unavailable on this host".into());
    }
    Ok(())
}

fn configure_probe_command(command: &mut Command) {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

fn validate_executable_file(path: &Path, label: &str) -> Result<PathBuf, String> {
    let metadata = fs::metadata(path).map_err(|error| {
        format!(
            "Configured {label} executable is unavailable ({}): {error}",
            path.display()
        )
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "Configured {label} executable is not a regular file: {}",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "Configured {label} executable is not executable: {}",
                path.display()
            ));
        }
    }
    let canonical = path.canonicalize().map_err(|error| {
        format!(
            "Cannot resolve {label} executable ({}): {error}",
            path.display()
        )
    })?;
    Ok(host_path(&canonical))
}

fn resolve_trusted_node(override_path: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(path) = override_path.filter(|path| !path.to_string_lossy().trim().is_empty()) {
        return validate_executable_file(path, "Node");
    }
    let mut command = Command::new("node");
    configure_probe_command(&mut command);
    let output = command
        .args(["-p", "process.execPath"])
        // Discovery itself is an engine bootstrap, not a business child.
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .output()
        .map_err(|error| {
            format!(
                "Node.js 22.19+ is required by Pi^n but could not be started: {error}. \
                 Install Node.js from https://nodejs.org/ or set PI_N_TRUSTED_NODE."
            )
        })?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let detail = detail.trim();
        return Err(if detail.is_empty() {
            "Cannot resolve trusted native Node executable; ensure Node.js 22.19+ is installed or set PI_N_TRUSTED_NODE".into()
        } else {
            format!("Cannot resolve trusted native Node executable: {detail}")
        });
    }
    let path = PathBuf::from(
        String::from_utf8(output.stdout)
            .map_err(|e| e.to_string())?
            .trim(),
    );
    if !path.is_absolute() || !path.is_file() {
        return Err("Invalid trusted native Node executable".into());
    }
    Ok(host_path(&path.canonicalize().map_err(|e| e.to_string())?))
}

/// Resolve the engine before applying business PATH. Never let an environment
/// replace the pinned Pi's Node executable with an arbitrary workspace binary.
pub(crate) fn trusted_node() -> Result<PathBuf, String> {
    static NODE: OnceLock<PathBuf> = OnceLock::new();
    if let Some(path) = NODE.get() {
        return Ok(path.clone());
    }
    let override_path = non_empty_env_path("PI_N_TRUSTED_NODE")
        .or_else(|| non_empty_env_path("PI_N_NODE_PATH"));
    let resolved = resolve_trusted_node(override_path.as_deref())?;
    let _ = NODE.set(resolved.clone());
    Ok(resolved)
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct HostPreflight {
    pub git_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git_error: Option<String>,
    pub xcode_clt_missing: bool,
    pub platform: &'static str,
}

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

fn git_install_guidance() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "Install Xcode Command Line Tools (`xcode-select --install`) or Git \
         (https://git-scm.com/download/mac), or set PI_N_TRUSTED_GIT to a valid git executable."
    }
    #[cfg(windows)]
    {
        "Install Git for Windows (https://git-scm.com/download/win), \
         or set PI_N_TRUSTED_GIT to a valid git.exe path."
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        "Install git using your system package manager (https://git-scm.com/downloads), \
         or set PI_N_TRUSTED_GIT to a valid git executable."
    }
}

fn git_unavailable_error() -> String {
    let binary = if cfg!(windows) { "git.exe" } else { "git" };
    format!(
        "Git is required by Pi^n, but no working {binary} executable was found. {}",
        git_install_guidance()
    )
}

const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const GIT_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(6);

fn run_git_probe(command: Command, deadline: Instant) -> Result<Vec<u8>, String> {
    crate::environment::controlled_probe_output(command, deadline)
}

#[cfg(target_os = "macos")]
fn macos_clt_installed(deadline: Instant) -> bool {
    let mut command = Command::new("/usr/bin/xcode-select");
    command.arg("-p");
    run_git_probe(command, deadline).is_ok_and(|stdout| !stdout.is_empty())
}

#[cfg(not(target_os = "macos"))]
fn macos_clt_installed(_deadline: Instant) -> bool {
    true
}

fn verify_git_executable(candidate: &Path, deadline: Instant) -> Result<PathBuf, String> {
    let resolved = validate_executable_file(candidate, "Git")?;
    #[cfg(target_os = "macos")]
    if (candidate == Path::new("/usr/bin/git") || resolved == Path::new("/usr/bin/git"))
        && !macos_clt_installed(deadline)
    {
        return Err(
            "macOS /usr/bin/git is an uninstalled Xcode Command Line Tools shim; \
             run `xcode-select --install` or install Git from https://git-scm.com/download/mac"
                .into(),
        );
    }
    let mut command = Command::new(&resolved);
    clear_git_environment(&mut command);
    command.arg("--version").env("GIT_TERMINAL_PROMPT", "0");
    let output = run_git_probe(command, deadline)
        .map_err(|error| format!("Cannot verify Git at {}: {error}", resolved.display()))?;
    if !String::from_utf8_lossy(&output).to_ascii_lowercase().contains("git version") {
        return Err(format!("Git executable at {} failed `--version` verification", resolved.display()));
    }
    Ok(resolved)
}

fn standard_git_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        for path in [
            "/opt/homebrew/bin/git",
            "/usr/local/bin/git",
            "/usr/bin/git",
            "/Library/Developer/CommandLineTools/usr/bin/git",
        ] {
            candidates.push(PathBuf::from(path));
        }
    }
    #[cfg(windows)]
    {
        for (env_var, suffix) in [
            ("ProgramFiles", r"Git\cmd\git.exe"),
            ("ProgramFiles(x86)", r"Git\cmd\git.exe"),
            ("LOCALAPPDATA", r"Programs\Git\cmd\git.exe"),
        ] {
            if let Some(base) = non_empty_env_path(env_var) {
                candidates.push(base.join(suffix));
            }
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        for path in ["/usr/bin/git", "/usr/local/bin/git"] {
            candidates.push(PathBuf::from(path));
        }
    }
    if let Some(managed) = non_empty_env_path("PI_N_MANAGED_GIT_PATH") {
        if !candidates.contains(&managed) {
            candidates.push(managed);
        }
    }
    candidates
}

fn resolve_trusted_git(
    override_path: Option<&Path>,
    path_var: Option<&std::ffi::OsStr>,
    standard_candidates: &[PathBuf],
) -> Result<PathBuf, String> {
    if let Some(path) = override_path.filter(|path| !path.to_string_lossy().trim().is_empty()) {
        return verify_git_executable(path, Instant::now() + GIT_PROBE_TIMEOUT)
            .map_err(|error| format!("{error}. {}", git_install_guidance()));
    }
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    let mut candidates = Vec::new();
    if let Some(value) = path_var {
        for directory in std::env::split_paths(value) {
            let candidate = directory.join(name);
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }
    for candidate in standard_candidates {
        if !candidates.contains(candidate) {
            candidates.push(candidate.clone());
        }
    }
    let mut clt_shim_error: Option<String> = None;
    let deadline = Instant::now() + GIT_DISCOVERY_TIMEOUT;
    for candidate in candidates {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        if candidate.is_file() {
            match verify_git_executable(&candidate, deadline.min(now + GIT_PROBE_TIMEOUT)) {
                Ok(verified) => return Ok(verified),
                Err(error) => {
                    if clt_shim_error.is_none()
                        && error.contains("Xcode Command Line Tools shim")
                    {
                        clt_shim_error = Some(error);
                    }
                }
            }
        }
    }
    if let Some(shim_error) = clt_shim_error {
        return Err(format!(
            "Git is required by Pi^n, but {shim_error}. Or set PI_N_TRUSTED_GIT to a valid git executable."
        ));
    }
    Err(git_unavailable_error())
}

/// Probe host Git availability for first-launch diagnostics and UI re-checks.
/// Re-probes cleanly whenever Git was previously absent because `trusted_git()`
/// only caches verified executables.
pub fn host_preflight() -> HostPreflight {
    match trusted_git() {
        Ok(path) => HostPreflight {
            git_available: true,
            git_path: Some(host_path(&path).to_string_lossy().into_owned()),
            git_error: None,
            xcode_clt_missing: false,
            platform: current_platform_name(),
        },
        Err(error) => HostPreflight {
            git_available: false,
            git_path: None,
            git_error: Some(error),
            xcode_clt_missing: cfg!(target_os = "macos")
                && !macos_clt_installed(Instant::now() + GIT_PROBE_TIMEOUT),
            platform: current_platform_name(),
        },
    }
}

/// Resolve the bootstrap Git before applying business PATH. The Pi^n-owned
/// entrypoint verifies the pinned Pi baseline with the host's Git; a business
/// environment may keep a deliberately minimal PATH and must not choose it.
pub(crate) fn trusted_git() -> Result<PathBuf, String> {
    static GIT: OnceLock<PathBuf> = OnceLock::new();
    if let Some(path) = GIT.get() {
        return Ok(path.clone());
    }
    let override_path = non_empty_env_path("PI_N_TRUSTED_GIT");
    let path_var = std::env::var_os("PATH");
    let standard = standard_git_candidates();
    let resolved = resolve_trusted_git(override_path.as_deref(), path_var.as_deref(), &standard)?;
    let _ = GIT.set(resolved.clone());
    Ok(resolved)
}

/// Absolute path to a trustworthy Bash. On Windows this is Git for Windows'
/// own `bin/bash.exe`, derived from the trusted Git's `--exec-path` — never the
/// System32 WSL launcher nor a business-PATH `bash`, which cannot run a native
/// `C:\...` script path. On Unix, the system Bash.
pub(crate) fn trusted_git_bash() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        static BASH: OnceLock<PathBuf> = OnceLock::new();
        if let Some(path) = BASH.get() {
            return Ok(path.clone());
        }
        let mut command = Command::new(trusted_git()?);
        command.arg("--exec-path").env_clear();
        for key in ["SystemRoot", "WINDIR"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        let output = crate::environment::controlled_output(command)?;
        let exec_dir = PathBuf::from(String::from_utf8(output).map_err(|e| e.to_string())?.trim());
        let shell = exec_dir
            .ancestors()
            .nth(3)
            .ok_or("Invalid native Git installation")?
            .join("bin/bash.exe");
        if !shell.is_file() {
            return Err("Native Git Bash is unavailable; no substitute".into());
        }
        let _ = BASH.set(shell.clone());
        Ok(shell)
    }
    #[cfg(not(windows))]
    {
        Ok(PathBuf::from("/bin/bash"))
    }
}

pub fn command(role: PiRole, repository: &Path, cwd: &Path) -> Result<Command, String> {
    let repository = crate::path_identity::actual_path(repository).map_err(|e| e.to_string())?;
    let cwd = crate::path_identity::actual_path(cwd).map_err(|e| e.to_string())?;
    validate_workspace(role, &repository, &cwd)?;
    if !crate::path_identity::same_path(&repository, &cwd) {
        return Err("Private workspaces require execution_command and its platform context".into());
    }
    let mut command = source_cli_command(Some(&cwd), &[])?;
    bind_source_case(&mut command, &repository);
    Ok(command)
}

/// Import the CLI from the trusted installation without treating any directory
/// as a user project. The ordinary execution path validates the project at claim.
#[cfg(not(feature = "fixture"))]
pub(crate) fn direct_prewarm_command() -> Result<Command, String> {
    // A Direct spare imports a large graph, then parks. Bound the nursery
    // left by that burst, not old-space capacity for later conversation turns.
    // Pass the flag to this process only, never through the project environment.
    let mut command = source_cli_command(None, &["--max-semi-space-size=8"])?;
    for key in ["PI_N_ORIGINAL_ROOT", "PI_N_WORKSPACE_ROOT", "PI_N_SOURCE_ALIAS", "PI_N_SOURCE_CASE_INSENSITIVE"] {
        command.env_remove(key);
    }
    Ok(command)
}

/// An unbound Home uses only global resources, never the installation's cwd.
#[cfg(not(feature = "fixture"))]
pub(crate) fn global_home_command() -> Result<Command, String> {
    source_cli_command(Some(&agent_dir()?), &[])
}

fn source_cli_command(cwd: Option<&Path>, node_args: &[&str]) -> Result<Command, String> {
    // Under npm run dev, the checkout itself may be the project being edited.
    // Startup prewarm, Home and later turns must import the same engine as
    // one another, even partway through an edit to the execution contract.
    let root = if std::env::var("PI_N_DEV_PIN_ENGINE").as_deref() == Ok("1") {
        prepared_runtime()?
    } else {
        installation_root()
    };
    let mut command = Command::new(trusted_node()?);
    command.args(node_args).arg(host_path(&root.join("engine/entrypoint.mjs")));
    command.current_dir(host_path(cwd.unwrap_or(&root.join("engine"))));
    command.env("PI_CODING_AGENT_DIR", host_path(&agent_dir()?));
    command.env_remove("PI_N_EXECUTION_KIND");
    command.env_remove("PI_N_AGENT_KIND");
    command.env_remove("PI_N_RUNTIME_CACHE_DIR");
    clear_git_environment(&mut command);
    bind_trusted_git(&mut command)?;
    bind_baseline_context(&mut command);
    command.env("PYTHONDONTWRITEBYTECODE", "1");
    Ok(command)
}

/// Per-backend-lifecycle verification context token. Child engine hosts share
/// this token to avoid repeating identical Git baseline and dependency scans
/// across Provider/Auth, Planner, and NodeAgent prewarm workers.
pub(crate) fn baseline_verification_context() -> &'static str {
    static CONTEXT: OnceLock<String> = OnceLock::new();
    CONTEXT.get_or_init(|| format!("{}:{}", std::process::id(), uuid::Uuid::new_v4()))
}

pub(crate) fn bind_baseline_context(command: &mut Command) {
    command.env("PI_N_BASELINE_CONTEXT", baseline_verification_context());
}

pub(crate) fn bind_source_case(command: &mut Command, source: &Path) {
    command.env(
        "PI_N_SOURCE_CASE_INSENSITIVE",
        if crate::path_identity::case_insensitive_volume(source) {
            "1"
        } else {
            "0"
        },
    );
}

/// The business launch binding replaces PATH before Pi/extension factories.
/// The bootstrap needs host Git even when that PATH omits it; the protected
/// PI_N_ namespace keeps business variables from forging the value.
pub(crate) fn bind_trusted_git(command: &mut Command) -> Result<(), String> {
    command.env("PI_N_TRUSTED_GIT", host_path(&trusted_git()?));
    Ok(())
}

// Both a published result and the accelerator proof launch a bound result
// program, not a Pi session. Install the contract before environment binding.
pub(crate) fn bind_result_program(command: &mut Command, repository: &Path, cwd: &Path) {
    crate::engine::bind_session_environment(command, &[]);
    command.arg("--pi-n-run-result")
        .env("PI_N_MODE", "result")
        .env("PI_N_EXECUTION_KIND", "graph")
        .env("PI_N_WORKSPACE_ROOT", host_path(cwd))
        .env("PI_N_ORIGINAL_ROOT", host_path(repository));
}

pub fn execution_command(
    role: PiRole,
    repository: &Path,
    cwd: &Path,
    data: &Path,
    session: &Path,
) -> Result<Command, String> {
    execution_command_scoped(role, repository, cwd, data, session, &[])
}

/// Validate scoped attachment and Hook script/output grants. Never
/// grant the whole Hook directory: it also contains credentials and localData.
pub(crate) fn validate_read_only_data_directory(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let directory = crate::path_safety::real_child_path(root, path, false)?
        .ok_or("Read-only runtime directory is missing")?;
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    let relative = directory
        .strip_prefix(&root)
        .map_err(|_| "Read-only runtime directory is outside the data root")?;
    let attachments = Path::new(crate::attachment_inputs::BUCKET);
    let is_attachment = relative.starts_with(attachments) && relative != attachments;
    let parts: Vec<_> = relative.iter().map(|part| part.to_str()).collect();
    let is_hook_directory = matches!(parts.as_slice(), [Some("ambient-hooks"), Some(project), Some(id), Some("scripts" | "outputs")]
        if project.len() == 40 && project.bytes().all(|c| c.is_ascii_hexdigit()) && uuid::Uuid::parse_str(id).is_ok());
    if !(is_attachment || is_hook_directory) {
        return Err(
            "Read-only runtime directory must contain Run attachments or Hook scripts or outputs".into(),
        );
    }
    Ok(directory)
}

/// Describe the private-execution deny set for model-visible diagnostics.
///
/// This value grants no access; the platform profile (macOS Seatbelt) or mount
/// layout (Linux bubblewrap) remains the boundary. It lets the engine report a
/// uniform "permission denied" for a denied path instead of the platform's raw
/// errno (EPERM on macOS; ENOENT for masked reads and EROFS for read-only
/// writes on Linux). `allowed` lists the exempted paths so a genuine error
/// inside them stays a genuine error rather than a reported denial.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[allow(clippy::too_many_arguments)]
fn denied_paths_value(
    repository: &Path,
    source: &Path,
    worktree_root: &Path,
    current: &Path,
    data: &Path,
    session: &Path,
    engine: &Path,
    merger_git: &[PathBuf],
    read_only_data: &[PathBuf],
) -> String {
    let mut allowed = vec![current.to_path_buf(), session.to_path_buf()];
    if let Ok(state) = crate::workspace_state::prepare(current) {
        allowed.push(state);
    }
    allowed.extend(merger_git.iter().cloned());
    let mut read_allowed = Vec::new();
    for path in read_only_data {
        read_allowed.push(path.clone());
        if let Ok(actual) = crate::path_identity::actual_path(path) {
            if actual != *path {
                read_allowed.push(actual);
            }
        }
    }
    let mut read = vec![
        source.to_path_buf(),
        worktree_root.to_path_buf(),
        data.to_path_buf(),
    ];
    if repository != source {
        read.push(repository.to_path_buf());
    }
    if let Ok(actual_data) = crate::path_identity::actual_path(data) {
        if actual_data != data {
            read.push(actual_data);
        }
    }
    if let Ok(actual_session) = crate::path_identity::actual_path(session) {
        if actual_session != session {
            allowed.push(actual_session);
        }
    }
    let mut write = read.clone();
    write.push(engine.to_path_buf());
    write.push(installation_root());
    let host = |paths: &[PathBuf]| {
        paths
            .iter()
            .map(|path| host_path(path).to_string_lossy().into_owned())
            .collect::<Vec<_>>()
    };
    serde_json::json!({
        "read": host(&read),
        "write": host(&write),
        "allowed": host(&allowed),
        "readAllowed": host(&read_allowed),
    })
    .to_string()
}

pub(crate) fn execution_command_scoped(
    role: PiRole,
    repository: &Path,
    cwd: &Path,
    data: &Path,
    session: &Path,
    read_only_data: &[PathBuf],
) -> Result<Command, String> {
    validate_workspace(role, repository, cwd)?;
    let source = crate::path_identity::actual_path(repository).map_err(|e| e.to_string())?;
    let current = crate::path_identity::actual_path(cwd).map_err(|e| e.to_string())?;
    let bound_data = crate::path_identity::actual_path(data).map_err(|e| e.to_string())?;
    let bound_session = crate::path_identity::actual_path(session).map_err(|e| e.to_string())?;
    if crate::workspace::scope_contains(&bound_data, &source)
        || crate::workspace::scope_contains(&bound_session, &source)
    {
        return Err("Agent runtime/session data must be outside the source project; existing data is retained, not migrated".into());
    }
    if crate::path_identity::same_path(&source, &current) {
        return command(role, &source, &current);
    }
    // `validate_workspace(role, repository, cwd)` above already called
    // `workspace_view::validate_ready` for non-source workspaces.
    crate::workspace_state::prepare(&current)?;
    let worktree_root = current
        .parent()
        .and_then(Path::parent)
        .filter(|root| is_managed_worktrees_or_workspaces_bucket(root))
        .ok_or("Graph workspace must be .pi-n-worktrees/<run>/<instance>")?;
    #[cfg(windows)]
    let _ = worktree_root; // Keep the same workspace layout validation on Windows.
    let engine = prepared_runtime()?;
    crate::path_identity::ensure_windows_path(&engine, "Native engine")?;
    crate::path_identity::ensure_windows_path(session, "Execution session")?;
    // A bound project view keeps its composition merge (MERGE_HEAD and the
    // unmerged index) in the hidden graph Git; the Merger is the only role that
    // targets it (through GIT_DIR). Expose exactly that repository to the
    // platform sandbox without opening graph history to node/Planner agents.
    let merger_git: Vec<PathBuf> = if role == PiRole::Merger {
        crate::workspace::private_git_dir(&current)
            .into_iter()
            .collect()
    } else {
        Vec::new()
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let denied_paths = denied_paths_value(
        repository,
        &source,
        worktree_root,
        &current,
        data,
        session,
        &engine,
        &merger_git,
        read_only_data,
    );
    #[cfg(target_os = "macos")]
    {
        let profile = session.join("execution-instance.sb");
        crate::sandbox::write_execution_profile_scoped(
            &profile,
            &source,
            worktree_root,
            &current,
            data,
            session,
            &engine,
            &crate::native::installation_root(),
            &[],
            &merger_git,
            read_only_data,
        )?;
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .arg("-f")
            .arg(profile)
            .arg(trusted_node()?)
            .arg(engine.join("engine/entrypoint.mjs"));
        command
            .current_dir(&current)
            .env("PI_CODING_AGENT_DIR", agent_dir()?)
            .env("PI_N_DENIED_PATHS", &denied_paths);
        clear_git_environment(&mut command);
        bind_trusted_git(&mut command)?;
        bind_baseline_context(&mut command);
        bind_runtime_cache(&mut command, &engine);
        bind_source_case(&mut command, &source);
        bind_process_paths(&mut command, session);
        bind_workspace_state(&mut command, &current)?;
        command.env("PYTHONDONTWRITEBYTECODE", "1");
        return Ok(command);
    }
    #[cfg(target_os = "windows")]
    {
        let _ = (data, read_only_data);
        let _ = &merger_git;
        let mut command = unsandboxed_command(&engine, &current)?;
        bind_source_case(&mut command, &source);
        bind_process_paths(&mut command, session);
        bind_workspace_state(&mut command, &current)?;
        Ok(command)
    }
    #[cfg(target_os = "linux")]
    {
        let pi_dir = agent_dir()?;
        let mut command = crate::linux_sandbox::execution_command_scoped(
            &source,
            worktree_root,
            &current,
            data,
            session,
            &engine,
            &pi_dir,
            &[],
            &merger_git,
            read_only_data,
        )?;
        command.env("PI_N_DENIED_PATHS", &denied_paths);
        clear_git_environment(&mut command);
        bind_trusted_git(&mut command)?;
        bind_baseline_context(&mut command);
        bind_runtime_cache(&mut command, &engine);
        bind_source_case(&mut command, &source);
        bind_process_paths(&mut command, session);
        bind_workspace_state(&mut command, &current)?;
        Ok(command)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (
            &merger_git,
            read_only_data,
            source,
            worktree_root,
            data,
            session,
            engine,
        );
        Err(
            "Native Graph execution is not available without a validated host filesystem sandbox"
                .into(),
        )
    }
}

/// Windows and fixture result launches use the host boundary directly.
#[cfg(any(windows, feature = "fixture"))]
fn unsandboxed_command(engine: &Path, current: &Path) -> Result<Command, String> {
    let mut command = Command::new(trusted_node()?);
    command
        .arg(host_path(&engine.join("engine/entrypoint.mjs")))
        .current_dir(host_path(current))
        .env("PI_CODING_AGENT_DIR", host_path(&agent_dir()?));
    clear_git_environment(&mut command);
    bind_trusted_git(&mut command)?;
    bind_baseline_context(&mut command);
    bind_runtime_cache(&mut command, engine);
    command.env("PYTHONDONTWRITEBYTECODE", "1");
    Ok(command)
}

/// Fixture result-entry launches substitute the engine and keep disposable
/// workspaces under the test data root, which production sandbox geometry
/// rejects. Platform boundaries stay covered by the native suites built
/// without the fixture feature.
#[cfg(feature = "fixture")]
pub fn fixture_execution_command(cwd: &Path) -> Result<Command, String> {
    unsandboxed_command(&prepared_runtime()?, cwd)
}

fn ensure_default_models_file(agent_dir: &Path) -> Result<(), String> {
    const EMPTY_MODELS_CONFIG: &str = "{\n  \"providers\": {}\n}\n";
    let path = agent_dir.join("models.json");
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(mut file) => {
            use std::io::Write;
            file.write_all(EMPTY_MODELS_CONFIG.as_bytes())
                .map_err(|e| e.to_string())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

/// Shared upstream-owned credentials/config; this is not a directory mapping.
pub fn agent_dir() -> Result<PathBuf, String> {
    let home = home_dir().ok_or("HOME or USERPROFILE is required")?;
    let path = if let Some(path) = environment_path("PI_CODING_AGENT_DIR") {
        expand_home_path(path)
    } else {
        home.join(".pi-n/pi-agent")
    };
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    ensure_default_models_file(&path)?;
    path.canonicalize().map_err(|e| e.to_string())
}

pub fn check_retired_leases(data: &Path) -> Result<(), String> {
    let directory = data.join("containers");
    if !directory.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_name().to_string_lossy().starts_with("pi-n-") {
            return Err(format!("发现旧执行器的未清理 lease：{}。请先使用旧版本停止对应执行并确认没有后台写入；新原生后端不会删除记录或接管旧执行。", entry.path().display()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_prewarm_is_async_single_flight_and_retries_after_failure() {
        use std::{sync::mpsc, time::Duration};
        static PREWARM: RuntimePrewarm = RuntimePrewarm::new();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = PREWARM.schedule(move |_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Err("test preparation failure".into())
        })
        .unwrap();
        // Scheduling returned while preparation is still blocked. Repeated
        // config saves/requests neither wait nor launch another copy.
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(PREWARM.schedule(|_| panic!("duplicate preparation")).is_none());
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        PREWARM.schedule(|_| Ok(())).unwrap().join().unwrap();
        assert!(PREWARM.schedule(|_| panic!("already prepared")).is_none());
    }

    #[cfg(not(feature = "fixture"))]
    #[test]
    fn graph_prewarm_cancels_queued_import_without_disarming_replacement() {
        use crate::engine::prewarm::imports::SDK;
        use std::sync::mpsc;
        static PREWARM: RuntimePrewarm = RuntimePrewarm::new();
        let busy = SDK.foreground();
        let (entered, queued) = mpsc::channel();
        let (done, cancelled) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        let timeout = Duration::from_secs(5);
        let old = PREWARM.schedule(move |token| {
            let permit = SDK.seed("GraphRuntime", || {
                let _ = entered.send(());
                token.load(Ordering::Acquire)
            });
            assert!(permit.is_none(), "cancelled cache writer was admitted");
            done.send(()).unwrap();
            wait.recv_timeout(timeout).unwrap();
            Err("old preparation failed".into())
        }).unwrap();
        queued.recv_timeout(timeout).unwrap();
        PREWARM.cancel();
        SDK.wake();
        cancelled.recv_timeout(timeout).unwrap();
        PREWARM.schedule(|_| Ok(())).unwrap().join().unwrap();
        resume.send(()).unwrap();
        old.join().unwrap();
        assert!(PREWARM.schedule(|_| panic!("replacement was lost")).is_none());
        drop(busy);
    }

    #[test]
    fn cache_writer_deadline_bounds_a_wedged_process() {
        const CHILD: &str = "PI_N_TEST_WEDGED_CACHE_WRITER";
        if std::env::var_os(CHILD).is_some() {
            thread::sleep(Duration::from_secs(10));
            return;
        }
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "native::tests::cache_writer_deadline_bounds_a_wedged_process"])
            .env(CHILD, "1");
        let start = Instant::now();
        let error = run_cache_writer(command, Duration::from_millis(250)).unwrap_err();
        assert!(error.contains("timed out"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn result_launch_sets_current_contract_and_clears_parent_identity() {
        let mut command = Command::new("node");
        command.env("PI_N_EXECUTION_CONTRACT", "outer").env("PI_N_ACTIVE_RUN_ID", "outer");
        bind_result_program(&mut command, Path::new("repo"), Path::new("work"));
        assert_eq!(command.get_args().next().unwrap(), "--pi-n-run-result");
        let env = command.get_envs().collect::<std::collections::HashMap<_, _>>();
        let get = |key: &str| env[std::ffi::OsStr::new(key)].and_then(|value| value.to_str());
        assert_eq!(get("PI_N_EXECUTION_CONTRACT"), Some(crate::execution_contract::binding()));
        assert_eq!(get("PI_N_MODE"), Some("result"));
        assert_eq!(get("PI_N_ACTIVE_RUN_ID"), None);
    }

    #[test]
    fn trusted_node_probe_never_loads_ambient_business_preloads() {
        const CHILD: &str = "PI_N_TEST_NODE_DISCOVERY_CHILD";
        if std::env::var_os(CHILD).is_some() {
            assert!(trusted_node().unwrap().is_absolute());
            println!("TRUSTED_NODE_PROBE_OK");
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("business-preload-ran");
        let preload = temp.path().join("business-preload.cjs");
        fs::write(
            &preload,
            format!(
                "require('node:fs').writeFileSync({},'injected');",
                serde_json::to_string(&marker.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "native::tests::trusted_node_probe_never_loads_ambient_business_preloads",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env(
                "NODE_OPTIONS",
                format!(
                    "--require {}",
                    serde_json::to_string(&native_test_path(&preload)).unwrap()
                ),
            )
            .env("NODE_PATH", temp.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stdout).contains("TRUSTED_NODE_PROBE_OK"),
            "child probe must actually run"
        );
        assert!(
            !marker.exists(),
            "trusted Node resolution must not execute a business preload"
        );
    }

    fn native_test_path(path: &Path) -> String {
        host_path(path).to_string_lossy().replace('\\', "/")
    }

    #[test]
    fn source_binding_named_like_a_graph_slot_keeps_its_own_git_directory() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp
            .path()
            .join(".pi-n-worktrees")
            .join(uuid::Uuid::new_v4().to_string())
            .join("source");
        fs::create_dir_all(&source).unwrap();
        crate::workspace::git(&source, &["init", "-q"]).unwrap();
        execution_command(
            PiRole::Planner,
            &source,
            &source,
            &temp.path().join("data"),
            &temp.path().join("session"),
        )
        .unwrap();
        assert!(
            source.join(".git").is_dir(),
            "source metadata must never be hidden as node metadata"
        );
        assert!(crate::workspace::private_git_dir(&source).is_none());
    }

    #[test]
    fn process_path_binding_preserves_host_bash_variables() {
        let temp = tempfile::tempdir().unwrap();
        let session = temp.path().join("session");
        let mut command = Command::new("node");
        for (key, value) in [
            ("CDPATH", "project-cd"),
            ("OLDPWD", "previous-dir"),
            ("GLOBIGNORE", "*.tmp"),
            ("TMPDIR", "host-temp"),
        ] {
            command.env(key, value);
        }

        bind_process_paths(&mut command, &session);

        for (key, expected) in [
            ("CDPATH", "project-cd"),
            ("OLDPWD", "previous-dir"),
            ("GLOBIGNORE", "*.tmp"),
        ] {
            assert!(command.get_envs().any(|(name, value)| {
                name == std::ffi::OsStr::new(key) && value == Some(std::ffi::OsStr::new(expected))
            }));
        }
        assert!(command.get_envs().any(|(name, value)| {
            name == std::ffi::OsStr::new("TMPDIR") && value == Some(session.as_os_str())
        }));
    }

    #[test]
    fn native_child_commands_clear_external_git_path_overrides() {
        let mut command = Command::new("node");
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_CONFIG_GLOBAL",
            "GIT_CONFIG_SYSTEM",
            "GIT_CONFIG_COUNT",
        ] {
            command.env(key, "external");
        }
        clear_git_environment(&mut command);
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_CONFIG_GLOBAL",
            "GIT_CONFIG_SYSTEM",
            "GIT_CONFIG_COUNT",
        ] {
            assert!(command
                .get_envs()
                .any(|(name, value)| name == std::ffi::OsStr::new(key) && value.is_none()));
        }
    }

    #[test]
    fn engine_bootstrap_binds_host_git_outside_the_business_path() {
        let git = trusted_git().unwrap();
        assert!(
            git.is_file(),
            "baseline verification requires a real Git: {}",
            git.display()
        );
        let mut command = Command::new("node");
        bind_trusted_git(&mut command).unwrap();
        let value = command
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new("PI_N_TRUSTED_GIT"))
            .and_then(|(_, value)| value)
            .expect("bootstrap Git binding is required");
        assert_eq!(Path::new(value), git);
    }

    #[test]
    fn engine_command_binds_python_dont_write_bytecode() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let cmd = command(PiRole::NodeAgent, &repo, &repo).unwrap();
        let value = cmd
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new("PYTHONDONTWRITEBYTECODE"))
            .and_then(|(_, value)| value)
            .expect("PYTHONDONTWRITEBYTECODE binding is required");
        assert_eq!(value, "1");
    }

    #[test]
    fn environment_paths_expand_home_without_rewriting_absolute_paths() {
        #[cfg(unix)]
        assert_eq!(expand_home_path(r"~\literal".into()), Path::new(r"~\literal"));
        let expanded = expand_home_path(PathBuf::from("~/pi-n-agent"));
        assert!(expanded.is_absolute(), "{}", expanded.display());
        assert!(expanded.ends_with("pi-n-agent"));
        let absolute = PathBuf::from("/tmp/absolute-agent");
        assert_eq!(expand_home_path(absolute.clone()), absolute);
    }

    #[test]
    fn installation_root_prefers_override_then_relocated_package_and_retains_dev_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let bundled = temp.path().join("Tauri Resources");
        let packaged = temp.path().join("Pi^n 安装 # %");
        let source = temp.path().join("source");
        let executable = packaged.join("pi-n");
        assert_eq!(
            installation_root_for(None, Some(&executable), &source),
            source
        );
        assert_eq!(
            installation_root_for(Some(Path::new("   ")), Some(&executable), &source),
            source
        );
        fs::create_dir_all(packaged.join("engine")).unwrap();
        fs::write(packaged.join("engine/entrypoint.mjs"), "").unwrap();
        assert_eq!(
            installation_root_for(None, Some(&executable), &source),
            packaged
        );
        assert_eq!(
            installation_root_for(Some(&bundled), Some(&executable), &source),
            bundled
        );
        assert_eq!(installation_root_for(None, None, &source), source);
    }

    #[test]
    fn trusted_node_override_resolves_configured_file_and_rejects_invalid_paths() {
        let temp = tempfile::tempdir().unwrap();
        let node = temp
            .path()
            .join(if cfg!(windows) { "node.exe" } else { "node" });
        fs::write(&node, b"stub").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&node, fs::Permissions::from_mode(0o644)).unwrap();
            let err = resolve_trusted_node(Some(&node)).unwrap_err();
            assert!(err.contains("not executable"), "{err}");
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let resolved = resolve_trusted_node(Some(&node)).unwrap();
        assert_eq!(resolved, host_path(&node.canonicalize().unwrap()));
        let missing = temp.path().join("missing-node");
        let err = resolve_trusted_node(Some(&missing)).unwrap_err();
        assert!(err.contains("unavailable"), "{err}");
        let err = resolve_trusted_node(Some(temp.path())).unwrap_err();
        assert!(err.contains("not a regular file"), "{err}");
        // Unset or blank override falls back to ambient Node resolution.
        assert!(resolve_trusted_node(None).unwrap().is_file());
        assert!(resolve_trusted_node(Some(Path::new("  "))).unwrap().is_file());
    }

    #[test]
    fn trusted_git_override_and_fallback_skip_broken_candidates_and_report_actionable_errors() {
        let temp = tempfile::tempdir().unwrap();
        let real_git = trusted_git().unwrap();
        let override_ok = resolve_trusted_git(Some(&real_git), None, &[]).unwrap();
        assert_eq!(override_ok, real_git);

        let missing = temp.path().join("missing-git");
        let err = resolve_trusted_git(Some(&missing), None, &[]).unwrap_err();
        assert!(err.contains("PI_N_TRUSTED_GIT"), "{err}");

        let broken_dir = temp.path().join("broken-bin");
        fs::create_dir_all(&broken_dir).unwrap();
        let broken_git = broken_dir.join(if cfg!(windows) { "git.exe" } else { "git" });
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(&broken_git, "#!/bin/sh\necho 'not git' >&2\nexit 1\n").unwrap();
            fs::set_permissions(&broken_git, fs::Permissions::from_mode(0o755)).unwrap();
        }
        #[cfg(windows)]
        {
            fs::write(&broken_git, b"not-a-valid-pe").unwrap();
        }
        let err = resolve_trusted_git(Some(&broken_git), None, &[]).unwrap_err();
        assert!(err.contains("PI_N_TRUSTED_GIT"), "{err}");

        // Broken candidate on PATH is skipped in favor of standard fallback.
        let path_with_broken = std::env::join_paths([&broken_dir]).unwrap();
        let recovered =
            resolve_trusted_git(None, Some(&path_with_broken), &[real_git.clone()]).unwrap();
        assert_eq!(recovered, real_git);

        // When no working Git exists on PATH or standard locations, produce an actionable error.
        let unavailable = resolve_trusted_git(None, Some(&path_with_broken), &[]).unwrap_err();
        assert!(
            unavailable.contains("Git is required by Pi^n")
                && unavailable.contains("PI_N_TRUSTED_GIT"),
            "{unavailable}"
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn trusted_git_probe_times_out() {
        #[cfg(windows)]
        let mut command = Command::new(PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"));
        #[cfg(windows)]
        command.args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 30"]);
        #[cfg(unix)]
        let mut command = Command::new("/bin/sleep");
        #[cfg(unix)]
        command.arg("30");
        let start = Instant::now();
        let error = run_git_probe(command, start + Duration::from_millis(200)).unwrap_err();
        assert!(error.contains("timed out"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn trusted_git_probe_times_out_if_a_descendant_outlives_the_probe() {
        const FIXTURE: &str = "PI_N_GIT_PROBE_DRAIN_FIXTURE";
        let run_fixture = || {
            let mut cmd = Command::new(std::env::current_exe().unwrap());
            cmd.args(["--exact", "native::tests::trusted_git_probe_times_out_if_a_descendant_outlives_the_probe"]);
            cmd
        };
        match std::env::var_os(FIXTURE).as_deref() {
            Some(mode) if mode == "parent" => {
                let _child = run_fixture().env(FIXTURE, "holder").spawn().unwrap();
                fs::write(std::env::var_os("PI_N_GIT_PROBE_DRAIN_MARKER").unwrap(), b"ready").unwrap();
                std::process::exit(0);
            }
            Some(mode) if mode == "holder" => std::thread::sleep(Duration::from_secs(5)),
            _ => {
                let dir = tempfile::tempdir().unwrap();
                let marker = dir.path().join("probe-exited");
                let mut cmd = run_fixture();
                cmd.env(FIXTURE, "parent").env("PI_N_GIT_PROBE_DRAIN_MARKER", &marker);
                let started = Instant::now();
                let error = run_git_probe(cmd, started + Duration::from_millis(400)).unwrap_err();
                assert!(marker.is_file(), "probe exited without starting its descendant");
                assert!(error.contains("timed out"), "{error}");
            }
        }
    }

    #[test]
    fn desktop_env_overrides_control_installation_root_and_trusted_executables() {
        const CHILD: &str = "PI_N_TEST_DESKTOP_OVERRIDES_CHILD";
        if std::env::var_os(CHILD).is_some() {
            println!(
                "{}",
                serde_json::json!({
                    "installationRoot": host_path(&installation_root()).to_string_lossy(),
                    "node": host_path(&trusted_node().unwrap()).to_string_lossy(),
                    "git": host_path(&trusted_git().unwrap()).to_string_lossy(),
                })
            );
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let resources = temp.path().join("Contents/Resources");
        fs::create_dir_all(&resources).unwrap();
        let fake_node = temp
            .path()
            .join(if cfg!(windows) { "bundled-node.exe" } else { "bundled-node" });
        fs::write(&fake_node, b"stub").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let real_git = trusted_git().unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "native::tests::desktop_env_overrides_control_installation_root_and_trusted_executables",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env("PI_N_INSTALLATION_ROOT", &resources)
            .env("PI_N_TRUSTED_NODE", &fake_node)
            .env("PI_N_TRUSTED_GIT", &real_git)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "stdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let line = String::from_utf8_lossy(&output.stdout)
            .lines()
            .find(|line| line.trim_start().starts_with('{'))
            .expect("missing JSON probe output")
            .to_owned();
        let parsed: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            Path::new(parsed["installationRoot"].as_str().unwrap()),
            host_path(&resources)
        );
        assert_eq!(
            Path::new(parsed["node"].as_str().unwrap()),
            host_path(&fake_node.canonicalize().unwrap())
        );
        assert_eq!(Path::new(parsed["git"].as_str().unwrap()), real_git);
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    fn source_role_launches_the_pinned_native_entrypoint() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let mut launcher = command(PiRole::Planner, &source, &source).unwrap();
        let result = launcher
            .arg("--version")
            .env("PI_CODING_AGENT_DIR", temp.path().join("agent"))
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(!result.stdout.is_empty());
    }

    #[test]
    fn external_project_git_metadata_is_a_valid_private_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let common = temp.path().join("git-common");
        fs::create_dir(&source).unwrap();
        crate::workspace::git(
            &source,
            &["init", "-q", "--separate-git-dir", common.to_str().unwrap()],
        )
        .unwrap();
        fs::write(source.join("file.txt"), "project\n").unwrap();
        crate::workspace::git(&source, &["add", "-A"]).unwrap();
        crate::workspace::git(&source, &["commit", "-qm", "base"]).unwrap();
        let base = crate::workspace::snapshot_repository(&source).unwrap();
        let slot = temp
            .path()
            .join(".pi-n-worktrees")
            .join(uuid::Uuid::new_v4().to_string())
            .join("node");
        crate::workspace::prepare(&source, &slot, &base, &[]).unwrap();
        assert!(slot.join(".git").is_file());
        validate_workspace(PiRole::NodeAgent, &source, &slot).unwrap();
    }

    #[test]
    fn overlapping_workspace_and_role_mismatch_are_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let node = temp.path().join("node");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&node).unwrap();
        assert!(validate_workspace(PiRole::NodeAgent, &source, &node)
            .unwrap_err()
            .contains("private Git"));
        assert!(validate_workspace(PiRole::Planner, &source, &node).is_err());
        let private = temp.path().join(".pi-n-workspaces/run/planner");
        fs::create_dir_all(&private).unwrap();
        crate::workspace::git(&private, &["init", "-q"]).unwrap();
        crate::workspace::git(&private, &["commit", "--allow-empty", "-qm", "base"]).unwrap();
        let error = validate_workspace(PiRole::Planner, &source, &private).unwrap_err();
        assert!(error.contains("source project"), "{error}");
        let private = temp
            .path()
            .join(".pi-n-worktrees")
            .join(uuid::Uuid::new_v4().to_string())
            .join("planner");
        let input = crate::workspace::materialize_shadow_repo(&source, &[]).unwrap();
        crate::workspace::prepare(&source, &private, &input, &[]).unwrap();
        assert!(validate_workspace(PiRole::Planner, &source, &private).is_err());
        assert!(command(PiRole::Planner, &source, &private)
            .unwrap_err()
            .contains("source project"));
        #[cfg(unix)]
        {
            let alias = temp.path().join("alias");
            std::os::unix::fs::symlink(&node, &alias).unwrap();
            assert!(validate_workspace(PiRole::NodeAgent, &source, &alias)
                .unwrap_err()
                .contains("private Git"));
            assert!(validate_workspace(PiRole::Planner, &source, &alias).is_err());
        }
    }

    #[test]
    fn merger_can_use_source_node_and_planner_workspaces_without_bypassing_validation() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        assert!(validate_workspace(PiRole::Merger, &source, &source).is_ok());
        let run = uuid::Uuid::new_v4().to_string();
        for name in ["node", "planner"] {
            let private = temp.path().join(".pi-n-worktrees").join(&run).join(name);
            fs::create_dir_all(&private).unwrap();
            assert!(validate_workspace(PiRole::Merger, &source, &private)
                .unwrap_err()
                .contains("private Git"));
            crate::workspace::git(&private, &["init", "-q"]).unwrap();
            assert!(validate_workspace(PiRole::Merger, &source, &private).is_err());
            let private = private.with_file_name(format!(
                "{}-v2",
                private.file_name().unwrap().to_string_lossy()
            ));
            let input = crate::workspace::materialize_shadow_repo(&source, &[]).unwrap();
            crate::workspace::prepare(&source, &private, &input, &[]).unwrap();
            validate_workspace(PiRole::Merger, &source, &private).unwrap();
            assert!(command(PiRole::Merger, &source, &private)
                .unwrap_err()
                .contains("platform context"));
        }
        let overlapping = source.join("nested");
        fs::create_dir(&overlapping).unwrap();
        crate::workspace::git(&overlapping, &["init", "-q"]).unwrap();
        assert!(validate_workspace(PiRole::Merger, &source, &overlapping)
            .unwrap_err()
            .contains("overlap"));
        assert!(validate_workspace(PiRole::Merger, &source, temp.path())
            .unwrap_err()
            .contains("overlap"));
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    fn source_planner_launcher_keeps_source_writes_and_graph_output() {
        let temp = tempfile::tempdir().unwrap();
        let base = host_path(&temp.path().canonicalize().unwrap());
        let source = base.join("源项目 space # %");
        let data = base.join("data");
        let session = data.join("planner-session");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&session).unwrap();
        let graph_path = session.join("graph.json");
        let probe = base.join("planner-probe.ts");
        fs::write(
            &probe,
            r#"import * as fs from 'node:fs';
export default function () {
  fs.writeFileSync(process.env.PI_N_GRAPH_PATH!, 'graph');
  fs.writeFileSync('planner-output', 'source content');
}
"#,
        )
        .unwrap();
        // Windows canonical paths use the extended prefix; macOS commonly
        // canonicalizes /var to /private/var. Both identities must stay native.
        let canonical_source = source.canonicalize().unwrap();
        let mut command = execution_command(
            PiRole::Planner,
            &canonical_source,
            &canonical_source,
            &data,
            &session,
        )
        .unwrap();
        assert_eq!(command.get_program(), trusted_node().unwrap().as_os_str());
        assert_eq!(
            command.get_current_dir(),
            Some(host_path(&canonical_source).as_path())
        );
        let output = command
            .args([
                "--mode",
                "json",
                "--print",
                "--no-session",
                "--no-skills",
                "--no-extensions",
                "--extension",
            ])
            .arg(&probe)
            .arg("--session-dir")
            .arg(&session)
            .env("PI_N_MODE", "planner")
            .env("PI_N_GRAPH_PATH", &graph_path)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read_to_string(&graph_path).unwrap(), "graph");
        assert_eq!(
            fs::read_to_string(source.join("planner-output")).unwrap(),
            "source content"
        );
    }

    #[cfg(not(feature = "fixture"))]
    #[test]
    fn web_dev_shares_the_startup_engine_across_home_and_source_turns() {
        // A separate process owns the runtime lease and the launcher flag.
        const CHILD: &str = "PI_N_TEST_DEV_ENGINE_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let temp = tempfile::tempdir().unwrap();
            let status = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "native::tests::web_dev_shares_the_startup_engine_across_home_and_source_turns",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .env("PI_N_DEV_PIN_ENGINE", "1")
                .env("PI_CODING_AGENT_DIR", temp.path().join("agent"))
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let warm = direct_prewarm_command().unwrap();
        let mut args = warm.get_args();
        assert_eq!(args.next().unwrap(), "--max-semi-space-size=8");
        let entry = args.next().unwrap();
        assert!(args.next().is_none());
        let runtime = prepared_runtime().unwrap();
        assert_ne!(runtime, installation_root());
        assert_eq!(entry, host_path(&runtime.join("engine/entrypoint.mjs")).as_os_str());
        assert_eq!(warm.get_current_dir().unwrap(), host_path(&runtime.join("engine")));
        let home = global_home_command().unwrap();
        assert_eq!(home.get_args().next(), Some(entry));
        assert_eq!(home.get_current_dir().unwrap(), host_path(&agent_dir().unwrap()));
        let project = tempfile::tempdir().unwrap();
        for role in [PiRole::Planner, PiRole::NodeAgent] {
            let bound = command(role, project.path(), project.path()).unwrap();
            assert_eq!(bound.get_args().next(), Some(entry));
            assert!(crate::path_identity::same_path(bound.get_current_dir().unwrap(), project.path()));
        }
    }

    #[test]
    fn planning_roles_use_source_aliases_without_private_workspaces_or_engine_copies() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("源项目 space # %");
        fs::create_dir(&source).unwrap();
        let canonical = source.canonicalize().unwrap();
        let alias = temp.path().join("source-link");
        crate::path_safety::directory_link(&source, &alias);
        for role in [PiRole::Planner] {
            for cwd in [&source, &canonical, &alias] {
                let command =
                    execution_command(role, &source, cwd, temp.path(), temp.path()).unwrap();
                assert_eq!(command.get_program(), trusted_node().unwrap().as_os_str());
                assert_eq!(
                    command.get_current_dir().unwrap().canonicalize().unwrap(),
                    canonical
                );
                assert_eq!(
                    command.get_args().next(),
                    Some(host_path(&installation_root().join("engine/entrypoint.mjs")).as_os_str())
                );
                assert!(!temp.path().join(".pi-n-workspaces").exists());
                assert!(!temp.path().join(".pi-n-worktrees").exists());
            }
        }
    }

    #[test]
    #[cfg(windows)]
    fn source_launcher_normalizes_windows_drive_and_unc_prefixes_only() {
        for (input, expected) in [
            (r"\\?\C:\源项目 space\src", r"C:\源项目 space\src"),
            (
                r"\\?\UNC\server\share\源项目 space",
                r"\\server\share\源项目 space",
            ),
            (r"C:\source\file", r"C:\source\file"),
        ] {
            assert_eq!(host_path(Path::new(input)), PathBuf::from(expected));
        }
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    fn planner_launcher_uses_source_tools_with_or_without_node_isolation() {
        let temp = tempfile::tempdir().unwrap();
        let base = host_path(&temp.path().canonicalize().unwrap());
        let source = base.join("source");
        let data = base.join("data");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&data).unwrap();
        crate::workspace::git(&source, &["init", "-q"]).unwrap();
        let engine = prepared_runtime().unwrap();
        let probe = base.join("planner-probe.ts");
        fs::write(&probe, r#"
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
export default async function () {
  try {
    assert.equal(realpathSync(process.cwd()), realpathSync(process.env.EXPECTED_CWD));
    const { default: policy } = await import(pathToFileURL(join(process.env.PI_N_TEST_RUNTIME, 'engine/prompt-extension.ts')).href);
    const tools = new Map(), beforeStart = [];
    policy({
      getAllTools: () => ['bash', 'edit', 'read', 'write', 'find', 'grep', 'ls'].map(name => ({ name, sourceInfo: { source: 'builtin' } })),
      registerTool(tool) { tools.set(tool.name, tool); },
      on(name, hook) { if (name === 'before_agent_start') beforeStart.push(hook); },
    }, 'bound');
    const names = [...tools.keys()].sort();
    assert.deepEqual(names, ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
    assert.ok(names.every(name => tools.get(name).defaultActive === false));
    const bash = tools.get('bash');
    const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
    await bash.execute('planner-cwd', { command: 'printf frontier > planner-probe.txt' });
    assert.equal(readFileSync('planner-probe.txt', 'utf8'), 'frontier');
    assert.match(text(await tools.get('ls').execute('list', {})), /planner-probe\.txt/);
    assert.equal(text(await bash.execute('pwd', { command: 'pwd -P' })), '.');
    assert.equal(text(await tools.get('read').execute('read', { path: join(process.env.PI_N_ORIGINAL_ROOT, 'planner-probe.txt') })), 'frontier');
    const modelPath = join(process.env.PI_N_ORIGINAL_ROOT, 'planner-plan.md');
    await tools.get('write').execute('write', { path: modelPath, content: 'planned: first\n' });
    assert.equal(readFileSync('planner-plan.md', 'utf8'), 'planned: first\n');
    await tools.get('edit').execute('edit', { path: modelPath, edits: [{ oldText: 'first', newText: 'second' }] });
    assert.equal(readFileSync('planner-plan.md', 'utf8'), 'planned: second\n');
    const options = { cwd: process.cwd(), appendSystemPrompt: 'Existing instructions.' };
    for (const hook of beforeStart) await hook({ systemPromptOptions: options });
    assert.equal(options.cwd, '.');
    assert.equal(options.appendSystemPrompt, 'Existing instructions.');
    process.exit(0);
  } catch (error) { console.error(error); process.exit(1); }
}
"#).unwrap();
        for isolate in ["true", "false"] {
            let session = data.join("planner-session");
            fs::create_dir_all(&session).unwrap();
            let mut command =
                execution_command(PiRole::Planner, &source, &source, &data, &session).unwrap();
            command
                .args([
                    "--mode",
                    "json",
                    "--print",
                    "--no-session",
                    "--no-extensions",
                    "--no-skills",
                    "--extension",
                ])
                .arg(&probe)
                .arg("--session-dir")
                .arg(&session)
                .env("PI_N_MODE", "planner")
                .env("PI_N_EXECUTION_KIND", "source")
                .env("PI_N_ISOLATED_WORKSPACES_ENABLED", isolate)
                .env("PI_N_TEST_RUNTIME", &engine)
                .env("EXPECTED_CWD", &source)
                .env("PI_N_ORIGINAL_ROOT", &source)
                .env("PI_N_SOURCE_ALIAS", &source)
                .env("PI_CODING_AGENT_DIR", base.join("agent"))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            crate::process_control::configure_command(&mut command);
            let child = command.spawn().unwrap();
            let _tree = crate::process_control::track(&child).unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(
                fs::read_to_string(source.join("planner-probe.txt")).unwrap(),
                "frontier"
            );
            assert_eq!(
                fs::read_to_string(source.join("planner-plan.md")).unwrap(),
                "planned: second\n"
            );
        }
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    fn graph_launcher_runs_parallel_native_tools_and_absolute_scripts() {
        let temp = tempfile::tempdir().unwrap();
        let base = host_path(&temp.path().canonicalize().unwrap());
        let source = base.join("source");
        let data = base.join("data"); // runtime state never belongs in the project
        let root = base.join(".pi-n-worktrees");
        let a = root.join("run/a");
        let b = root.join("run/b");
        for path in [&source, &data, &a, &b] {
            fs::create_dir_all(path).unwrap();
        }
        // Linux also checks the source's (possibly external) Git common dir.
        crate::workspace::git(&source, &["init", "-q"]).unwrap();
        fs::write(source.join("source-marker"), "SOURCE").unwrap();
        let input = crate::workspace::snapshot_repository(&source).unwrap();
        for path in [&a, &b] {
            crate::workspace::prepare(&source, path, &input, &[]).unwrap();
        }
        let other_session = data.join("sessions/other/private");
        fs::create_dir_all(other_session.parent().unwrap()).unwrap();
        fs::write(&other_session, "SESSION").unwrap();
        let external = base.join("external.cjs");
        fs::write(
            &external,
            "require('node:fs').writeFileSync('external-ran',process.argv[2])",
        )
        .unwrap();
        let material = base.join("material.txt");
        fs::write(&material, "external material").unwrap();
        let probe = base.join("probe.ts");
        fs::write(
            &probe,
            include_str!("../../scripts/native-tools-launcher-probe.ts"),
        )
        .unwrap();
        let engine = prepared_runtime().unwrap();
        let mut workers = Vec::new();
        for (label, role, cwd, sibling) in [
            ("A", PiRole::NodeAgent, &a, &b),
            ("B", PiRole::Merger, &b, &a),
        ] {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&source, cwd.join("source-link")).unwrap();
                std::os::unix::fs::symlink(&material, cwd.join("external-link")).unwrap();
            }
            #[cfg(windows)]
            fs::copy(&material, cwd.join("external-link")).unwrap();
            let session = data.join(format!("sessions/{label}"));
            fs::create_dir_all(&session).unwrap();
            let mut command = execution_command(role, &source, cwd, &data, &session).unwrap();
            // The production profile already makes the Pi^n installation
            // read-only (write-denied) on every platform boundary.
            command
                .args([
                    "--mode",
                    "json",
                    "--print",
                    "--no-session",
                    "--no-extensions",
                    "--no-skills",
                    "--extension",
                ])
                .arg(&probe)
                .arg("--session-dir")
                .arg(&session)
                .env(
                    "PI_N_MODE",
                    if role == PiRole::Merger {
                        "merger"
                    } else {
                        "node"
                    },
                )
                .env("PI_N_EXECUTION_KIND", "graph")
                .env("PI_N_ISOLATED_WORKSPACES_ENABLED", "true")
                .env("PI_N_ORIGINAL_ROOT", &source)
                .env("PI_N_SOURCE_ALIAS", &source)
                .env("PI_N_TEST_RUNTIME", &engine)
                .env("PI_N_TEST_LABEL", label)
                .env("PI_N_TEST_EXTERNAL", &external)
                .env("PI_N_TEST_SIBLING", sibling.join("private"))
                .env("PI_N_TEST_OTHER_SESSION", &other_session)
                .env("PI_CODING_AGENT_DIR", base.join(format!("agent-{label}")))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            crate::process_control::configure_command(&mut command);
            let child = command.spawn().unwrap();
            let tree = crate::process_control::track(&child).unwrap();
            workers.push((label, child, tree));
        }
        for (label, worker, _tree) in workers {
            let output = worker.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "{label}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            let cwd = if label == "A" { &a } else { &b };
            assert_eq!(
                fs::read_to_string(cwd.join("launcher-tools-passed")).unwrap(),
                label
            );
            assert_eq!(
                fs::read_to_string(data.join(format!("sessions/{label}/probe-session-write")))
                    .unwrap(),
                label
            );
        }
        assert_eq!(fs::read_to_string(a.join("mapped.txt")).unwrap(), "final-A");
        assert_eq!(fs::read_to_string(b.join("mapped.txt")).unwrap(), "final-B");
        assert_eq!(
            fs::read_to_string(source.join("source-marker")).unwrap(),
            "SOURCE"
        );
        assert_eq!(fs::read_to_string(other_session).unwrap(), "SESSION");
        assert!(!source.join("mapped.txt").exists());
    }

    #[test]
    fn stale_leases_block_startup_without_discarding_evidence() {
        let temp = tempfile::tempdir().unwrap();
        check_retired_leases(temp.path()).unwrap();
        let directory = temp.path().join("containers");
        fs::create_dir(&directory).unwrap();
        let record = directory.join("pi-n-old-execution");
        fs::write(&record, "1").unwrap();
        assert!(check_retired_leases(temp.path()).is_err());
        assert_eq!(fs::read_to_string(record).unwrap(), "1");
    }

    #[test]
    fn ensure_default_models_file_creates_empty_config_without_overwriting() {
        let temp = tempfile::tempdir().unwrap();
        let models_path = temp.path().join("models.json");
        ensure_default_models_file(temp.path()).unwrap();
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&models_path).unwrap()).unwrap();
        assert_eq!(parsed, serde_json::json!({ "providers": {} }));

        let custom = r#"{"providers":{"custom":{"models":[{"id":"m1"}]}}}"#;
        fs::write(&models_path, custom).unwrap();
        ensure_default_models_file(temp.path()).unwrap();
        assert_eq!(fs::read_to_string(&models_path).unwrap(), custom);
    }

    #[test]
    fn host_rust_toolchain_variables_preserve_existing_host_dirs_and_respect_overrides() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("user-home");
        let rustup = home.join(".rustup");
        let cargo = home.join(".cargo");
        fs::create_dir_all(&rustup).unwrap();
        fs::create_dir_all(&cargo).unwrap();

        let vars = host_rust_toolchain_variables_for(Some(&home), |_| false, None);
        assert_eq!(
            vars,
            vec![
                ("RUSTUP_HOME", host_path(&rustup)),
                ("CARGO_HOME", host_path(&cargo)),
            ]
        );

        let with_override =
            host_rust_toolchain_variables_for(Some(&home), |key| key == "CARGO_HOME", None);
        assert_eq!(with_override, vec![("RUSTUP_HOME", host_path(&rustup))]);

        let excluded = host_rust_toolchain_variables_for(Some(&home), |_| false, Some(&home));
        assert!(excluded.is_empty());

        let empty_home = temp.path().join("empty-home");
        fs::create_dir_all(&empty_home).unwrap();
        assert!(host_rust_toolchain_variables_for(Some(&empty_home), |_| false, None).is_empty());

        assert!(
            host_rust_toolchain_variables_for(Some(Path::new("relative-home")), |_| false, None)
                .is_empty()
        );

        let project_root = temp.path().join("project");
        let inside_project = project_root.join("linked-cargo");
        fs::create_dir_all(&inside_project).unwrap();
        let symlink_home = temp.path().join("symlink-home");
        fs::create_dir_all(&symlink_home).unwrap();
        crate::path_safety::directory_link(&inside_project, &symlink_home.join(".cargo"));
        assert!(
            host_rust_toolchain_variables_for(
                Some(&symlink_home),
                |_| false,
                Some(&project_root),
            )
            .is_empty()
        );
    }

    #[test]
    fn host_playwright_browsers_variable_preserves_existing_cache_and_respects_overrides() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("user-home");
        let cache = if cfg!(target_os = "macos") {
            home.join("Library/Caches/ms-playwright")
        } else if cfg!(windows) {
            home.join("AppData/Local/ms-playwright")
        } else {
            home.join(".cache/ms-playwright")
        };
        fs::create_dir_all(&cache).unwrap();

        assert_eq!(
            host_playwright_browsers_variable_for(Some(&home), None, |_| false, None),
            Some(("PLAYWRIGHT_BROWSERS_PATH", host_path(&cache)))
        );
        assert_eq!(
            host_playwright_browsers_variable_for(
                Some(&home),
                None,
                |key| key == "PLAYWRIGHT_BROWSERS_PATH",
                None,
            ),
            None
        );
        assert_eq!(
            host_playwright_browsers_variable_for(Some(&home), None, |_| false, Some(&home)),
            None
        );
        let empty = temp.path().join("empty-home");
        fs::create_dir_all(&empty).unwrap();
        assert_eq!(
            host_playwright_browsers_variable_for(Some(&empty), None, |_| false, None),
            None
        );
    }
}
