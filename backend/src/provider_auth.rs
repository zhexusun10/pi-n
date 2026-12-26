//! Local-only Provider/Auth transport. The child owns upstream ModelRuntime;
//! Pi^n never reads auth.json or implements credential refresh/storage.
#[cfg(not(feature = "fixture"))]
use crate::engine::prewarm::{Pool, Ticket, Worker};
use crate::model_window::CatalogWindows;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

static TRANSPORT: OnceLock<Transport> = OnceLock::new();

// Estimate lookups must not initialize the transport, acquire its IPC lock,
// or refresh credentials. Clone only the index, never the response.
pub(crate) fn cached_model_windows() -> CatalogWindows {
    TRANSPORT
        .get()
        .and_then(Transport::cached_windows)
        .unwrap_or_default()
}

// Match verifyBaseline in scripts/pi-baseline.mjs. Packaged runtimes verify
// their bundled manifest in Node; don't wait for the host Git probe/download
// before serving their model catalog. Source checkouts still need trusted Git.
fn uses_bundled_baseline(root: &Path) -> bool {
    let pi = root.join("pi");
    !pi.join(".git").exists() && pi.join(".pi-n-bundled-manifest.json").is_file()
}

struct Bridge {
    child: Child,
    process_tree: crate::process_control::ProcessTree,
    input: mpsc::SyncSender<Vec<u8>>,
    output: mpsc::Receiver<String>,
    #[cfg(not(feature = "fixture"))]
    ready_ms: u128,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.process_tree.terminate();
        let _ = self.child.wait();
        self.process_tree.mark_reaped_if_empty();
    }
}

impl Bridge {
    fn start() -> Result<Self, String> {
        let root = crate::native::installation_root();
        let mut command = Command::new(crate::native::trusted_node()?);
        command
            // The host verifies the installation and installs the source
            // resolver before importing any Pi modules.
            .arg(crate::native::host_path(
                &root.join("engine/provider-host.ts"),
            ))
            .current_dir(&root)
            .env("PI_CODING_AGENT_DIR", crate::native::agent_dir()?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !uses_bundled_baseline(&root) {
            crate::native::bind_trusted_git(&mut command)?;
        }
        crate::native::bind_baseline_context(&mut command);
        Self::spawn(&mut command)
    }

    fn spawn(command: &mut Command) -> Result<Self, String> {
        crate::process_control::configure_command(command);
        let mut child = command
            .spawn()
            .map_err(|_| "Cannot start Provider/Auth Adapter. Run npm run pi:setup.")?;
        // Shared credential/login transport is backend-owned, even on a cold
        // miss initiated inside a Run. Cancelling that Run must not kill it.
        let process_tree =
            crate::process_control::with_owner("", || crate::process_control::track(&child))
                .inspect_err(|_error| {
                    let _ = child.kill();
                    let _ = child.wait();
                })?;
        let mut stdin = child.stdin.take().ok_or("Adapter input unavailable")?;
        let (input, input_rx) = mpsc::sync_channel::<Vec<u8>>(4);
        thread::spawn(move || {
            for payload in input_rx {
                if stdin.write_all(&payload).is_err() || stdin.flush().is_err() {
                    break;
                }
            }
        });
        let stdout = child.stdout.take().ok_or("Adapter output unavailable")?;
        let stderr = child.stderr.take();
        if let Some(stderr) = stderr {
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    let Ok(line) = line else { break };
                    eprintln!("[provider_auth] {line}");
                }
            });
        }
        let (tx, output) = mpsc::sync_channel(1);
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if line.len() > 4 * 1024 * 1024 || tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            process_tree,
            input,
            output,
            #[cfg(not(feature = "fixture"))]
            ready_ms: 0,
        })
    }

    fn call(
        &mut self,
        body: &Value,
        timeout: Duration,
        cancelled: impl Fn() -> bool,
    ) -> Result<Value, String> {
        if cancelled() {
            return Err("Provider/Auth Adapter stopped".into());
        }
        let mut encoded = serde_json::to_vec(body).map_err(|_| "Invalid adapter request")?;
        if encoded.len() > 128 * 1024 {
            return Err("Adapter request too large".into());
        }
        encoded.push(b'\n');
        self.input
            .try_send(encoded)
            .map_err(|_| "Adapter disconnected")?;
        let deadline = Instant::now() + timeout;
        let line = loop {
            if cancelled() {
                return Err("Provider/Auth Adapter stopped".into());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("Adapter timed out or stopped. Restart login.".into());
            }
            match self
                .output
                .recv_timeout(remaining.min(Duration::from_millis(50)))
            {
                Ok(line) => break line,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("Adapter disconnected".into()),
            }
        };
        let value: Value = serde_json::from_str(&line).map_err(|_| "Invalid adapter response")?;
        if value["version"] != 1 {
            return Err("Incompatible Provider/Auth Adapter".into());
        }
        Ok(value)
    }
}

#[cfg(not(feature = "fixture"))]
impl Bridge {
    fn prepare(ticket: Ticket) -> Result<Self, String> {
        if ticket.cancelled() {
            return Err("Superseded Provider/Auth preparation".into());
        }
        let started = Instant::now();
        let mut bridge = Self::start()?;
        let id = uuid::Uuid::new_v4().to_string();
        let response = bridge.call(
            &serde_json::json!({
                "version": 1, "operation": "pi_n_prepare", "id": id,
            }),
            Duration::from_secs(30),
            || ticket.cancelled(),
        )?;
        if response["id"] != id || response["result"]["ready"] != true {
            return Err("Invalid Provider/Auth readiness response".into());
        }
        bridge.ready_ms = started.elapsed().as_millis();
        Ok(bridge)
    }
}

#[cfg(not(feature = "fixture"))]
impl Worker for Bridge {
    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
    fn ready_ms(&self) -> u128 {
        self.ready_ms
    }
    fn retire(self) {
        drop(self);
    }
}

struct CachedCatalog {
    // Picker preferences affect the wire response, not model capacities.
    response: Option<Arc<Value>>,
    windows: CatalogWindows,
}

struct Transport {
    active: Mutex<Option<Bridge>>,
    // Provider/model discovery is read-only and is shared by startup,
    // Settings and the composer. Keep the last accepted result in the
    // backend too, so a second Settings opening does not re-enter the
    // single Provider/Auth IPC bridge while it is warming up.
    catalog_cache: Mutex<Option<CachedCatalog>>,
    catalog_singleflight: Mutex<()>,
    catalog_generation: AtomicU64,
    stopped: AtomicBool,
    #[cfg(not(feature = "fixture"))]
    prepared: Pool<(), Bridge>,
}

impl Transport {
    fn new() -> Self {
        Self {
            active: Mutex::new(None),
            catalog_cache: Mutex::new(None),
            catalog_singleflight: Mutex::new(()),
            catalog_generation: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
            #[cfg(not(feature = "fixture"))]
            prepared: Pool::new("Provider/Auth"),
        }
    }

    fn invalidate_catalog_cache(&self) {
        if let Ok(mut cache) = self.catalog_cache.lock() {
            self.catalog_generation.fetch_add(1, Ordering::SeqCst);
            *cache = None;
        }
    }

    fn accept_result(&self, operation: &str, generation: u64, result: &Value) {
        let complete = result["status"] == "complete";
        if operation == "catalog" {
            self.store_catalog_cache(generation, result.clone());
        } else if operation == "logout"
            || (complete && matches!(operation, "login" | "poll" | "respond" | "cancel"))
        {
            self.invalidate_catalog_cache();
        } else if operation == "set_model_visibility"
            || (operation == "extension_command" && complete)
        {
            // Picker edits and extension commands can change preferences,
            // but a completed command is not a completed login. Reload the
            // picker on its next read without losing online-only estimates.
            if let Ok(mut cache) = self.catalog_cache.lock() {
                if let Some(catalog) = cache.as_mut() {
                    catalog.response = None;
                }
            }
        }
    }

    fn cached_windows(&self) -> Option<CatalogWindows> {
        Some(self.catalog_cache.lock().ok()?.as_ref()?.windows.clone())
    }

    fn cached_response(&self) -> Option<Value> {
        if self.stopped.load(Ordering::SeqCst) {
            return None;
        }
        // Copy the potentially large wire response outside the lock shared
        // with snapshot readers.
        let response = self.catalog_cache.lock().ok()?.as_ref()?.response.clone()?;
        Some((*response).clone())
    }

    fn store_catalog_cache(&self, expected_generation: u64, response: Value) {
        let windows = CatalogWindows::from_response(&response);
        if let Ok(mut cache) = self.catalog_cache.lock() {
            if self.catalog_generation.load(Ordering::SeqCst) == expected_generation {
                *cache = Some(CachedCatalog {
                    response: Some(Arc::new(response)),
                    windows,
                });
            }
        }
    }

    #[cfg(not(feature = "fixture"))]
    fn warm_with(&self, prepare: impl FnOnce(Ticket) -> Result<Bridge, String> + Send + 'static) {
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        // A busy/claimed host already owns login jobs. Never wait for it or
        // start a spare host. Initialization happens outside both pool/IPC locks.
        let Ok(active) = self.active.try_lock() else {
            return;
        };
        if active.is_none() {
            self.prepared
                .request((), move |ticket| prepare(ticket).map(|bridge| ((), bridge)));
        }
    }

    fn request(&self, body: Value) -> Result<Value, String> {
        self.request_with(body, Bridge::start)
    }

    fn request_with(
        &self,
        body: Value,
        start: impl FnOnce() -> Result<Bridge, String>,
    ) -> Result<Value, String> {
        let operation = body["operation"].as_str().unwrap_or_default();
        if body["version"] != 1
            || !matches!(
                operation,
                "catalog"
                    | "codex_usage"
                    | "claude_usage"
                    | "a2a_settings"
                    | "configure_a2a"
                    | "acp_settings"
                    | "configure_acp"
                    | "add_to_t3"
                    | "model_visibility"
                    | "set_model_visibility"
                    | "login"
                    | "poll"
                    | "respond"
                    | "cancel"
                    | "logout"
                    | "extension_command"
            )
        {
            return Err("Invalid Provider/Auth Adapter operation".into());
        }
        let generation = self.catalog_generation.load(Ordering::SeqCst);
        let mut active = self.active.lock().map_err(|_| "Adapter lock unavailable")?;
        if self.stopped.load(Ordering::SeqCst) {
            return Err("Provider/Auth Adapter stopped".into());
        }
        if active.is_none() {
            #[cfg(not(feature = "fixture"))]
            let ready = self.prepared.take_if(&(), |_| true);
            #[cfg(feature = "fixture")]
            let ready = None;
            if ready.is_none() {
                // Pending preparation is a miss, not a foreground wait. Cancel
                // it before the normal cold path to bound the host budget.
                #[cfg(not(feature = "fixture"))]
                self.prepared.invalidate();
            }
            *active = Some(match ready {
                Some(bridge) => bridge,
                None => start()?,
            });
        }
        let response = active
            .as_mut()
            .unwrap()
            .call(&body, Duration::from_secs(40), || {
                self.stopped.load(Ordering::SeqCst)
            });
        match response {
            Ok(mut value) if value.get("error").is_none() => {
                // Publish in IPC order, before releasing active. A delayed cold
                // read must not undo a later explicit refresh or picker edit.
                let result = value.get_mut("result").map(Value::take).unwrap_or_default();
                self.accept_result(operation, generation, &result);
                Ok(result)
            }
            Ok(_) => {
                Err("Provider/Auth operation failed. Refresh providers or restart login.".into())
            }
            Err(error) => {
                *active = None;
                Err(error)
            }
        }
    }

    fn begin_shutdown(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        #[cfg(not(feature = "fixture"))]
        self.prepared.shutdown();
    }

    fn shutdown(&self) {
        self.begin_shutdown();
        if let Ok(mut active) = self.active.lock() {
            *active = None;
        }
        #[cfg(not(feature = "fixture"))]
        if !self.prepared.wait_idle(Duration::from_secs(5)) {
            eprintln!("[Pi^n] Provider/Auth preparation shutdown timed out");
        }
    }
}

pub fn request(body: Value) -> Result<Value, String> {
    let catalog = body["operation"] == "catalog";
    let refresh = body["refresh"].as_bool().unwrap_or(false);
    let cacheable_request = body["version"].as_u64() == Some(1) && catalog && !refresh;
    let transport = TRANSPORT.get_or_init(Transport::new);
    // Join cold reads, then publish through the same generation check as
    // an explicit refresh. Keep the lease through cache publication.
    let _singleflight = if cacheable_request && !transport.stopped.load(Ordering::SeqCst) {
        if let Some(response) = transport.cached_response() {
            return Ok(response);
        }
        let lease = transport
            .catalog_singleflight
            .lock()
            .map_err(|_| "Catalog lock unavailable")?;
        if let Some(response) = transport.cached_response() {
            return Ok(response);
        }
        Some(lease)
    } else {
        None
    };
    if body["operation"] == "logout" {
        // Fence an in-flight read even before logout acquires the IPC lock.
        transport.invalidate_catalog_cache();
    }
    transport.request(body)
}

/// Import-only readiness. Does not enumerate/check credentials or call a model.
#[cfg(not(feature = "fixture"))]
pub(crate) fn warm() {
    if !cfg!(test) {
        TRANSPORT
            .get_or_init(Transport::new)
            .warm_with(Bridge::prepare);
    }
}

pub(crate) fn begin_shutdown() {
    // Initialize even if no bridge exists so a concurrent first request cannot
    // create/rearm the shared host after shutdown begins.
    TRANSPORT.get_or_init(Transport::new).begin_shutdown();
}

pub fn shutdown() {
    TRANSPORT.get_or_init(Transport::new).shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_bundled_provider_auth_can_skip_the_git_probe() {
        let root = tempfile::tempdir().unwrap();
        let pi = root.path().join("pi");
        std::fs::create_dir(&pi).unwrap();
        assert!(!uses_bundled_baseline(root.path()));
        std::fs::write(pi.join(".pi-n-bundled-manifest.json"), b"{}").unwrap();
        assert!(uses_bundled_baseline(root.path()));
        // Git worktrees and submodules may have a .git file rather than a directory.
        std::fs::write(pi.join(".git"), b"gitdir: elsewhere").unwrap();
        assert!(!uses_bundled_baseline(root.path()));
    }

    #[test]
    fn test_provider_auth_catalog() {
        let transport = Transport::new();
        let result = transport.request(serde_json::json!({
            "version": 1,
            "operation": "catalog",
            "refresh": false,
        }));
        assert!(
            result.is_ok(),
            "Expected catalog to succeed, got: {:?}",
            result.err()
        );
        let val = result.unwrap();
        assert!(val.get("providers").is_some());
        transport.shutdown();
    }

    #[test]
    fn acp_settings_are_opt_in_and_shared_with_the_standalone_launcher() {
        let directory = tempfile::tempdir().unwrap();
        let root = crate::native::installation_root();
        let transport = Transport::new();
        let request = || serde_json::json!({"version": 1, "operation": "acp_settings"});
        let view = transport
            .request_with(request(), || {
                let mut command = Command::new("node");
                command
                    .arg("engine/provider-host.ts")
                    .current_dir(&root)
                    .env("PI_CODING_AGENT_DIR", directory.path())
                    .env("T3CODE_HOME", directory.path().join("t3"))
                    .env("PI_OFFLINE", "1")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                Bridge::spawn(&mut command)
            })
            .unwrap();
        assert_eq!(view["settings"]["enabled"], false);
        assert_eq!(view["stats"]["connections"], 0);
        let a2a = || {
            transport
                .request(serde_json::json!({"version": 1, "operation": "a2a_settings"}))
                .unwrap()
        };
        assert_eq!(a2a()["enabled"], false);
        transport
            .request(
                serde_json::json!({"version": 1, "operation": "configure_a2a", "enabled": true}),
            )
            .unwrap();
        assert_eq!(a2a()["enabled"], true);
        assert_eq!(
            transport.request(request()).unwrap()["settings"]["enabled"],
            false
        );
        assert!(!directory.path().join("a2a.json").exists());
        let add = || {
            transport
                .request(serde_json::json!({"version": 1, "operation": "add_to_t3"}))
                .unwrap()
        };
        assert_eq!(add()["status"], "acp_off");
        let config = &view["config"]["providerInstances"]["pi-n"]["config"];
        assert_eq!(config["commandArgs"][1], "acp");
        assert!(Path::new(config["commandArgs"][0].as_str().unwrap()).is_file());
        let change = |patch: Value| {
            transport.request(serde_json::json!({
                "version": 1, "operation": "configure_acp", "change": patch
            }))
        };
        change(serde_json::json!({"enabled": true, "idleMinutes": 0})).unwrap();
        assert!(change(serde_json::json!({"maxWorkers": 0})).is_err());
        let persisted = transport.request(request()).unwrap();
        assert_eq!(persisted["settings"]["enabled"], true);
        assert_eq!(persisted["settings"]["maxWorkers"], 3);
        assert_eq!(add()["status"], "missing");
        let data = directory.path().join("t3/userdata");
        std::fs::create_dir_all(&data).unwrap();
        assert_eq!(add()["status"], "added");
        let installed: Value =
            serde_json::from_slice(&std::fs::read(data.join("settings.json")).unwrap()).unwrap();
        assert_eq!(installed, view["config"]);
        assert_eq!(add()["status"], "exists");
        assert_eq!(persisted["settings"]["idleMinutes"], 0);
        assert!(!directory.path().join("acp-runtime").exists());
        transport.shutdown();
    }

    #[test]
    fn extension_commands_use_the_selected_project_without_a_run() {
        let directory = tempfile::tempdir().unwrap();
        let own = directory.path().join("own");
        let global = directory.path().join("global");
        let project = directory.path().join("project");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::create_dir_all(global.join("extensions")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let project_alias = directory.path().join("project-alias");
        crate::path_safety::directory_link(&project, &project_alias);
        let project = project_alias;
        let probe = global.join("extensions/probe.ts");
        std::fs::write(&probe, "export default function(pi) { pi.registerCommand('custom-settings', { handler: async (_args, ctx) => ctx.ui.notify(ctx.cwd, 'info') }); }").unwrap();
        let probe_key = crate::path_identity::path_key(&probe);
        std::fs::write(
            own.join("extensions.json"),
            serde_json::json!({ "overrides": { probe_key: true } }).to_string(),
        )
        .unwrap();
        let root = crate::native::installation_root();
        let transport = Transport::new();
        let request = |command: Value| {
            serde_json::json!({
                "version": 1, "operation": "extension_command", "command": command,
            })
        };
        let catalog = transport
            .request_with(
                request(serde_json::json!({"operation": "catalog", "repository": project})),
                || {
                    let mut command = Command::new("node");
                    command
                        .arg(crate::native::host_path(
                            &root.join("engine/provider-host.ts"),
                        ))
                        .current_dir(&root)
                        .env("PI_CODING_AGENT_DIR", &own)
                        .env("PI_N_GLOBAL_PI_AGENT_DIR", &global)
                        .env("PI_N_ISOLATED_PI_MODELS", "1")
                        .env("PI_N_ISOLATED_PI_SEARCH", "1")
                        .env("PI_OFFLINE", "1")
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped());
                    Bridge::spawn(&mut command)
                },
            )
            .unwrap();
        assert!(catalog["commands"]
            .as_array()
            .unwrap()
            .iter()
            .any(|command| command["name"] == "custom-settings"));
        let command_id = uuid::Uuid::new_v4().to_string();
        let fields = |operation: &str| {
            serde_json::json!({
                "operation": operation, "instance": catalog["instance"], "commandId": command_id,
                "repository": project, "text": "/custom-settings",
            })
        };
        transport.request(request(fields("execute"))).unwrap();
        let mut complete = false;
        let mut messages = Vec::new();
        for _ in 0..3000 {
            let result = transport.request(request(fields("poll"))).unwrap();
            messages.extend(result["events"].as_array().unwrap().iter().cloned());
            if result["status"] != "pending" {
                assert_eq!(result["status"], "complete", "{result}");
                complete = true;
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(complete);
        assert!(
            messages.iter().any(|event| {
                event["method"] == "notify"
                    && event["message"].as_str().is_some_and(|message| {
                        crate::path_identity::same_path(std::path::Path::new(message), &project)
                    })
            }),
            "selected project notification missing: {messages:?}"
        );
        assert!(!own.join("sessions").exists());
        transport.shutdown();
    }

    #[cfg(not(feature = "fixture"))]
    mod prewarm {
        use super::*;
        use std::sync::{atomic::AtomicUsize, Arc};

        fn catalog() -> Value {
            serde_json::json!({"version": 1, "operation": "catalog", "refresh": false})
        }
        fn fake_bridge() -> Result<Bridge, String> {
            let mut command = Command::new("node");
            command.args(["-e", "require('node:readline').createInterface({input:process.stdin}).on('line',()=>console.log(JSON.stringify({version:1,result:{pid:process.pid}})))"])
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            Bridge::spawn(&mut command)
        }

        #[test]
        fn auth_prewarm_claims_one_backend_owned_host_and_shutdown_cannot_rearm_it() {
            let transport = Transport::new();
            let starts = Arc::new(AtomicUsize::new(0));
            for _ in 0..3 {
                let starts = starts.clone();
                transport.warm_with(move |_| {
                    starts.fetch_add(1, Ordering::SeqCst);
                    fake_bridge()
                });
            }
            assert!(transport.prepared.wait_idle(Duration::from_secs(5)));
            let pid = crate::process_control::with_owner("auth-prewarm-caller", || {
                transport
                    .request_with(catalog(), || panic!("ready host must be claimed"))
                    .unwrap()["pid"]
                    .clone()
            });
            crate::process_control::terminate_owner("auth-prewarm-caller");
            assert_eq!(transport.request(catalog()).unwrap()["pid"], pid);
            transport.warm_with(|_| panic!("active auth host must not be duplicated"));
            assert_eq!(starts.load(Ordering::SeqCst), 1);
            assert!(
                transport
                    .request(serde_json::json!({"version":1,"operation":"pi_n_prepare"}))
                    .is_err(),
                "private readiness is not a public auth operation"
            );
            transport.shutdown();
            assert!(transport.request(catalog()).is_err());
            transport.warm_with(|_| panic!("shutdown must not rearm preparation"));
            assert!(transport.prepared.wait_idle(Duration::from_secs(1)));
        }

        #[test]
        fn pending_auth_prewarm_is_a_miss_and_late_completion_cannot_replace_active_host() {
            let transport = Transport::new();
            let (entered_tx, entered_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            transport.warm_with(move |_| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap(); // deliberately complete after invalidation
                fake_bridge()
            });
            entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let pid = crate::process_control::with_owner("cold-auth-caller", || {
                transport.request_with(catalog(), fake_bridge).unwrap()["pid"].clone()
            });
            crate::process_control::terminate_owner("cold-auth-caller");
            release_tx.send(()).unwrap();
            assert!(transport.prepared.wait_idle(Duration::from_secs(5)));
            assert!(transport.prepared.take_if(&(), |_| true).is_none());
            assert_eq!(transport.request(catalog()).unwrap()["pid"], pid);
            transport.shutdown();
        }

        #[test]
        fn failed_auth_prewarm_retries_and_eof_releases_the_claimed_host() {
            let transport = Transport::new();
            transport.warm_with(|_| Err("synthetic preparation failure".into()));
            assert!(transport.prepared.wait_idle(Duration::from_secs(5)));
            transport.warm_with(|_| fake_bridge());
            assert!(transport.prepared.wait_idle(Duration::from_secs(5)));
            transport
                .request_with(catalog(), || panic!("retry must be claimable"))
                .unwrap();
            transport
                .active
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .process_tree
                .terminate();
            assert!(transport.request(catalog()).is_err());
            assert!(transport.active.lock().unwrap().is_none());
            transport.request_with(catalog(), fake_bridge).unwrap();
            transport.shutdown();
        }

        #[test]
        fn shutdown_interrupts_an_active_auth_receive_without_the_ipc_lock() {
            let transport = Arc::new(Transport::new());
            let (entered_tx, entered_rx) = mpsc::channel();
            let caller = transport.clone();
            let request = thread::spawn(move || {
                caller.request_with(catalog(), || {
                    let mut command = Command::new("node");
                    command
                        .args(["-e", "process.stdin.resume();setInterval(()=>{},1000)"])
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped());
                    let bridge = Bridge::spawn(&mut command)?;
                    entered_tx.send(()).unwrap();
                    Ok(bridge)
                })
            });
            entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            transport.begin_shutdown();
            assert!(request.join().unwrap().is_err());
            assert!(transport.active.lock().unwrap().is_none());
            transport.shutdown();
        }

        #[test]
        fn shutdown_cancels_auth_preparation_without_waiting_for_its_readiness_deadline() {
            let transport = Transport::new();
            let (entered_tx, entered_rx) = mpsc::channel();
            transport.warm_with(move |ticket| {
                entered_tx.send(()).unwrap();
                while !ticket.cancelled() {
                    thread::sleep(Duration::from_millis(5));
                }
                Err("cancelled".into())
            });
            entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            transport.shutdown();
            assert!(transport.prepared.wait_idle(Duration::from_millis(100)));
        }
    }

    #[test]
    fn picker_edits_and_commands_preserve_online_windows_until_credentials_change() {
        let transport = Transport::new();
        let generation = transport.catalog_generation.load(Ordering::SeqCst);
        let catalog = serde_json::json!({"models": [
            {"provider":"online", "id":"runtime-only", "contextWindow":123456}
        ]});
        for (operation, result) in [
            (
                "set_model_visibility",
                serde_json::json!({"hiddenModels":["online/runtime-only"]}),
            ),
            (
                "extension_command",
                serde_json::json!({"status":"complete"}),
            ),
        ] {
            transport.accept_result("catalog", generation, &catalog);
            assert_eq!(transport.cached_response().as_ref(), Some(&catalog));
            transport.accept_result(operation, generation, &result);
            assert!(transport.cached_response().is_none(), "{operation}");
            assert_eq!(
                transport
                    .cached_windows()
                    .and_then(|index| index.estimate("online/runtime-only")),
                Some(123456),
                "{operation}"
            );
        }
        transport.accept_result(
            "poll",
            generation,
            &serde_json::json!({"status":"complete"}),
        );
        assert!(transport.cached_windows().is_none());
    }

    #[test]
    fn stale_in_flight_catalog_does_not_overwrite_concurrent_invalidation() {
        let transport = Transport::new();
        let response = |window| {
            serde_json::json!({
                "models": [{"provider":"test", "id":"model", "contextWindow":window}]
            })
        };
        let before = transport.catalog_generation.load(Ordering::SeqCst);
        transport.store_catalog_cache(before, response(100));
        let previous_view = transport.cached_windows().unwrap();
        transport.invalidate_catalog_cache();
        transport.store_catalog_cache(before, response(200));
        assert!(transport.cached_response().is_none());
        assert!(transport.cached_windows().is_none());

        let current = transport.catalog_generation.load(Ordering::SeqCst);
        transport.store_catalog_cache(current, response(300));
        transport.store_catalog_cache(before, response(400));
        assert_eq!(transport.cached_response(), Some(response(300)));
        assert_eq!(
            transport.cached_windows().unwrap().estimate("test/model"),
            Some(300)
        );
        assert_eq!(previous_view.estimate("test/model"), Some(100));
    }
}
