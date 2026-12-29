//! The app and the updater share one process owner. Startup and explicit
//! retries run off the UI thread; address lookups only join the active launch.
#[cfg(desktop)]
use crate::terminal;
use crate::{
    managed_git::{
        existing_managed_git, expected_managed_git_path, GitBootstrapManager, GitBootstrapStatus,
    },
    paths::{resolve_desktop_user_path, resolve_runtime_paths_with_path},
    sidecar::{BackendError, BackendSidecar, SidecarConfig},
};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{Manager, Resource};

type Launch = dyn Fn(&AtomicBool, &OnceLock<GitBootstrapManager>, bool) -> Result<BackendSidecar, BackendError>
    + Send
    + Sync;

enum Phase {
    Starting,
    Ready(BackendSidecar),
    Failed(BackendError),
    Stopped,
}

struct Supervisor {
    phase: Mutex<Phase>,
    changed: Condvar,
    stopping: AtomicBool,
    git: OnceLock<GitBootstrapManager>,
    launch: Box<Launch>,
}

#[derive(Clone)]
pub struct BackendState(Arc<Supervisor>);

// Tauri clears application resources before launching the installer. Guard
// the supervisor (including in-flight and future children), not one PID.
struct SidecarShutdownGuard(BackendState);
impl Resource for SidecarShutdownGuard {}
impl Drop for SidecarShutdownGuard {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}

#[cfg(desktop)]
struct TerminalShutdownGuard(Arc<terminal::DesktopTerminals>);
#[cfg(desktop)]
impl Resource for TerminalShutdownGuard {}
#[cfg(desktop)]
impl Drop for TerminalShutdownGuard {
    fn drop(&mut self) {
        self.0.kill_all();
    }
}

impl BackendState {
    fn start(
        launch: impl Fn(
                &AtomicBool,
                &OnceLock<GitBootstrapManager>,
                bool,
            ) -> Result<BackendSidecar, BackendError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        let state = Self(Arc::new(Supervisor {
            phase: Mutex::new(Phase::Starting),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
            git: OnceLock::new(),
            launch: Box::new(launch),
        }));
        let worker = state.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("pi-n-startup".into())
            .spawn(move || worker.launch(false))
        {
            state.publish(Err(format!("Cannot start backend worker: {error}").into()));
        }
        state
    }

    fn launch(&self, retry: bool) {
        let start = Instant::now();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            (self.0.launch)(&self.0.stopping, &self.0.git, retry)
        }))
        .unwrap_or_else(|_| Err("Backend startup worker failed".into()));
        eprintln!(
            "[Pi^n-desktop] Backend startup retry={retry} elapsed_ms={} ready={}",
            start.elapsed().as_millis(),
            result.is_ok()
        );
        self.publish(result);
    }

    fn publish(&self, outcome: Result<BackendSidecar, BackendError>) {
        let mut phase = self.0.phase.lock().unwrap_or_else(|e| e.into_inner());
        *phase = if self.0.stopping.load(Ordering::Acquire) {
            // Shutdown cannot return to the updater before this child is gone.
            drop(outcome);
            Phase::Stopped
        } else {
            match outcome {
                Ok(sidecar) => Phase::Ready(sidecar),
                Err(message) => {
                    eprintln!("[Pi^n-desktop] Startup failed: {message}");
                    Phase::Failed(message)
                }
            }
        };
        self.0.changed.notify_all();
    }

    pub fn backend_url(&self) -> Result<String, BackendError> {
        self.resolve(false)
    }

    // Called on a blocking worker. A waiter on Starting consumes that
    // attempt, even if it failed; it never chains another retry.
    pub(crate) fn resolve(&self, mut restart: bool) -> Result<String, BackendError> {
        let mut phase = self.0.phase.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if self.0.stopping.load(Ordering::Acquire) {
                return Err(BackendError::shutdown());
            }
            match &*phase {
                Phase::Starting => {
                    restart = false;
                    phase = self
                        .0
                        .changed
                        .wait(phase)
                        .unwrap_or_else(|e| e.into_inner());
                }
                Phase::Ready(child) => match child.backend_url() {
                    Err(error) if child.stopped() => *phase = Phase::Failed(error),
                    result => return result,
                },
                Phase::Failed(message) if !restart => return Err(message.clone()),
                Phase::Failed(_) => {
                    *phase = Phase::Starting;
                    drop(phase);
                    self.launch(true);
                    return self.backend_url();
                }
                Phase::Stopped => return Err(BackendError::shutdown()),
            }
        }
    }

    pub(crate) fn git_status(&self, retry: bool) -> GitBootstrapStatus {
        match self.0.git.get() {
            Some(manager) if retry => manager.retry(),
            Some(manager) => manager.status(),
            None => GitBootstrapStatus::downloading(),
        }
    }

    pub(crate) fn begin_shutdown(&self) {
        self.0.stopping.store(true, Ordering::Release);
        self.0.changed.notify_all();
    }

    pub fn shutdown(&self) {
        self.begin_shutdown();
        let mut phase = self.0.phase.lock().unwrap_or_else(|e| e.into_inner());
        while matches!(*phase, Phase::Starting) {
            phase = self
                .0
                .changed
                .wait(phase)
                .unwrap_or_else(|e| e.into_inner());
        }
        if let Phase::Ready(child) = &*phase {
            child.shutdown();
        }
        *phase = Phase::Stopped;
    }
}

fn dev_repo_root() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(Path::to_path_buf)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

fn prepare(
    data: &Path,
    resources: Option<&Path>,
    exe: Option<&Path>,
    dev: Option<&Path>,
    bundled: bool,
) -> Result<SidecarConfig, String> {
    let path = resolve_desktop_user_path();
    let resolved = resolve_runtime_paths_with_path(resources, exe, dev, bundled, path.as_deref())?;
    let git = resolved.trusted_git.or_else(|| existing_managed_git(data));
    let mut config = SidecarConfig::new(
        resolved.backend_executable,
        resolved.installation_root,
        resolved.bundled_node,
        git,
        data.join("data"),
    );
    config.managed_git_path = expected_managed_git_path(data);
    config.base_path = path;
    Ok(config)
}

pub(crate) fn setup(
    app: &mut tauri::App,
    windows_autostart: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let data = app.path().app_data_dir()?;
    let resources = app.path().resource_dir().ok();
    let exe = std::env::current_exe().ok();
    let state = BackendState::start(move |stopping, git, retry| {
        let mut config = prepare(
            &data,
            resources.as_deref(),
            exe.as_deref(),
            dev_repo_root().as_deref(),
            !cfg!(debug_assertions),
        )?;
        if stopping.load(Ordering::Acquire) {
            return Err(BackendError::shutdown());
        }
        let manager =
            git.get_or_init(|| GitBootstrapManager::new(data.clone(), config.trusted_git.clone()));
        if retry {
            manager.refresh_discovery(config.trusted_git.clone());
        }
        manager.start_background_if_needed();
        if windows_autostart && !retry {
            config.startup_timeout = Duration::from_secs(90);
        }
        BackendSidecar::start_cancellable(config, stopping)
    });
    app.resources_table()
        .add(SidecarShutdownGuard(state.clone()));
    app.manage(state);
    #[cfg(desktop)]
    {
        let manager = Arc::new(terminal::DesktopTerminals::new());
        app.resources_table()
            .add(TerminalShutdownGuard(Arc::clone(&manager)));
        app.manage(manager);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn startup_is_async_and_only_explicit_retry_can_launch_again() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = attempts.clone();
        let gate = Arc::new(std::sync::Barrier::new(2));
        let worker = gate.clone();
        let state = BackendState::start(move |_, _, retry| {
            let n = count.fetch_add(1, Ordering::SeqCst);
            if !retry {
                worker.wait();
            }
            Err(format!("failure-{n}").into())
        });
        gate.wait();
        for _ in 0..3 {
            assert_eq!(state.backend_url().unwrap_err().message, "failure-0");
        }
        assert_eq!(state.resolve(true).unwrap_err().message, "failure-1");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        drop(SidecarShutdownGuard(state.clone()));
        assert_eq!(state.resolve(true).unwrap_err(), BackendError::shutdown());
        state.shutdown();
    }

    #[test]
    fn shutdown_fences_an_in_flight_launch_and_wakes_waiters() {
        let state = BackendState::start(|stopping, _, _| {
            while !stopping.load(Ordering::Acquire) {
                std::thread::yield_now();
            }
            Err("cancelled".into())
        });
        let waiter = state.clone();
        let join = std::thread::spawn(move || waiter.backend_url());
        state.shutdown();
        assert_eq!(join.join().unwrap().unwrap_err(), BackendError::shutdown());
    }

    #[test]
    fn retry_reaps_the_failed_child_and_guard_owns_the_replacement() {
        use std::process::{Command, Stdio};
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = attempts.clone();
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("closed");
        let marker = done.clone();
        let state = BackendState::start(move |_, _, _| {
            let n = count.fetch_add(1, Ordering::SeqCst);
            let mut command = Command::new(
                std::env::var_os("npm_node_execpath").unwrap_or_else(|| "node".into()),
            );
            command.env_remove("NODE_OPTIONS").arg("-e").arg(r#"
                const retry = process.argv[1] === "1";
                console.log(JSON.stringify({type:"pi_n_ready",port: retry ? 43220 : 43219,dataDir:"test"}));
                if (retry) {
                    process.stdin.resume();
                    process.stdin.on("end", () => require("fs").writeFileSync(process.argv[2], "closed"));
                }
            "#).arg(n.to_string()).arg(&marker);
            crate::sidecar::configure_child_isolation(&mut command);
            let child = command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| e.to_string())?;
            BackendSidecar::start_child(child, Duration::from_secs(10), Duration::from_secs(3))
        });
        let deadline = Instant::now() + Duration::from_secs(12);
        while state.backend_url().is_ok() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        let error = state.backend_url().unwrap_err();
        assert_eq!(error.kind, crate::sidecar::BackendErrorKind::Closed);
        assert!(error.message.contains("exited unexpectedly"));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        let waiters: Vec<_> = (0..8)
            .map(|_| {
                let state = state.clone();
                std::thread::spawn(move || state.resolve(true))
            })
            .collect();
        for waiter in waiters {
            assert_eq!(waiter.join().unwrap().unwrap(), "http://127.0.0.1:43220");
        }
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        drop(SidecarShutdownGuard(state.clone()));
        assert!(done.exists());
        assert_eq!(state.resolve(true).unwrap_err(), BackendError::shutdown());
    }

    #[test]
    fn initialize_backend_fails_cleanly_when_bundled_resources_are_absent() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("app-data");
        let resources = temp.path().join("empty-resources");
        std::fs::create_dir_all(&resources).unwrap();
        let error = prepare(&data, Some(&resources), None, None, true).unwrap_err();
        assert!(
            error.contains("Bundled Pi^n runtime resources are missing"),
            "{error}"
        );
        assert!(!data.join("data").exists());
    }
}
