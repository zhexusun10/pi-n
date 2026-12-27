//! Host resources outlive the webview and must also shut down during an update.
#[cfg(desktop)]
use crate::terminal;
use crate::{
    managed_git::{existing_managed_git, expected_managed_git_path, GitBootstrapManager},
    paths::{resolve_desktop_user_path, resolve_runtime_paths_with_path, ResolvedRuntimePaths},
    sidecar::{BackendSidecar, SidecarConfig, DEFAULT_STARTUP_TIMEOUT},
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::{Manager, Resource};

pub struct BackendState {
    outcome: Result<Arc<BackendSidecar>, String>,
}

/// Resource registered in Tauri's app-level `ResourceTable` so `cleanup_before_exit()`
/// (called by `tauri-plugin-updater` on Windows right after signature verification and
/// installer extraction, immediately before launching NSIS and calling `std::process::exit(0)`)
/// shuts down the `pi-n` sidecar before the installer replaces bundled binaries.
struct SidecarShutdownGuard(Arc<BackendSidecar>);

impl Resource for SidecarShutdownGuard {}

impl Drop for SidecarShutdownGuard {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}

#[cfg(desktop)]
struct TerminalShutdownGuard(Arc<terminal::TerminalManager>);

#[cfg(desktop)]
impl Resource for TerminalShutdownGuard {}

#[cfg(desktop)]
impl Drop for TerminalShutdownGuard {
    fn drop(&mut self) {
        self.0.kill_all();
    }
}

impl BackendState {
    pub fn ready(sidecar: BackendSidecar) -> Self {
        Self {
            outcome: Ok(Arc::new(sidecar)),
        }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            outcome: Err(message.into()),
        }
    }

    pub fn sidecar(&self) -> Option<Arc<BackendSidecar>> {
        self.outcome.as_ref().ok().map(Arc::clone)
    }

    pub fn backend_url(&self) -> Result<String, String> {
        match &self.outcome {
            Ok(sidecar) => sidecar.backend_url(),
            Err(error) => Err(error.clone()),
        }
    }

    pub fn shutdown(&self) {
        if let Ok(sidecar) = &self.outcome {
            let _ = sidecar.shutdown();
        }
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

fn initialize_backend(
    app_data_dir: &Path,
    resource_dir: Option<&Path>,
    current_exe: Option<&Path>,
    dev_root: Option<&Path>,
    require_bundled_node: bool,
    startup_timeout: Duration,
) -> Result<(BackendSidecar, GitBootstrapManager), String> {
    let desktop_user_path = resolve_desktop_user_path();
    let resolved: ResolvedRuntimePaths = resolve_runtime_paths_with_path(
        resource_dir,
        current_exe,
        dev_root,
        require_bundled_node,
        desktop_user_path.as_deref(),
    )?;

    let effective_git = resolved
        .trusted_git
        .or_else(|| existing_managed_git(app_data_dir));
    let git_bootstrap = GitBootstrapManager::new(app_data_dir.to_path_buf(), effective_git.clone());
    git_bootstrap.start_background_if_needed();

    let data_dir = app_data_dir.join("data");
    let mut config = SidecarConfig::new(
        resolved.backend_executable,
        resolved.installation_root,
        resolved.bundled_node,
        effective_git,
        data_dir,
    );
    config.managed_git_path = expected_managed_git_path(app_data_dir);
    config.base_path = desktop_user_path;
    config.startup_timeout = startup_timeout;
    let sidecar = BackendSidecar::start(config)?;
    Ok((sidecar, git_bootstrap))
}

pub(crate) fn setup(
    app: &mut tauri::App,
    windows_autostart: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Cannot resolve Tauri application data directory: {error}"))?;
    let resource_dir = app.path().resource_dir().ok();
    let current_exe = std::env::current_exe().ok();
    let require_bundled_node = !cfg!(debug_assertions);

    let (state, git_bootstrap) = match initialize_backend(
        &app_data_dir,
        resource_dir.as_deref(),
        current_exe.as_deref(),
        dev_repo_root().as_deref(),
        require_bundled_node,
        // Login services compete for CPU and disk during recovery. Do
        // not terminate the sidecar at the normal interactive deadline.
        if windows_autostart {
            Duration::from_secs(90)
        } else {
            DEFAULT_STARTUP_TIMEOUT
        },
    ) {
        Ok((sidecar, git_bootstrap)) => {
            eprintln!(
                "[Pi^n-desktop] Backend ready at {} (data: {})",
                sidecar.info().base_url,
                sidecar.info().data_dir
            );
            (BackendState::ready(sidecar), git_bootstrap)
        }
        Err(error) => {
            eprintln!("[Pi^n-desktop] Startup failed: {error}");
            (
                BackendState::failed(error),
                GitBootstrapManager::new(app_data_dir.clone(), None),
            )
        }
    };

    if let Some(sidecar) = state.sidecar() {
        app.resources_table().add(SidecarShutdownGuard(sidecar));
    }
    #[cfg(desktop)]
    {
        let terminal_manager = Arc::new(terminal::TerminalManager::new());
        app.resources_table()
            .add(TerminalShutdownGuard(Arc::clone(&terminal_manager)));
        app.manage(terminal_manager);
    }
    app.manage(state);
    app.manage(git_bootstrap);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn backend_state_surfaces_setup_failure_and_handles_idempotent_shutdown() {
        let state = BackendState::failed("Bundled runtime missing");
        let err = state.backend_url().unwrap_err();
        assert_eq!(err, "Bundled runtime missing");
        state.shutdown();
        assert_eq!(state.backend_url().unwrap_err(), "Bundled runtime missing");
    }

    #[test]
    fn initialize_backend_fails_cleanly_when_bundled_resources_are_absent() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let empty_res = temp.path().join("empty-resources");
        fs::create_dir_all(&empty_res).unwrap();

        let err = initialize_backend(
            &app_data,
            Some(&empty_res),
            None,
            None,
            true,
            DEFAULT_STARTUP_TIMEOUT,
        )
        .err()
        .unwrap();
        assert!(
            err.contains("Bundled Pi^n runtime resources are missing"),
            "{err}"
        );
        // Setup failure must not leave a partial `data` directory behind.
        assert!(!app_data.join("data").exists());
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_shutdown_guard_stops_sidecar_when_resource_is_dropped() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fake-backend.sh");
        fs::write(
            &script,
            "#!/bin/sh\nprintf '{\"type\":\"pi_n_ready\",\"port\":43219,\"dataDir\":\"/tmp/d\"}\\n'\nwhile IFS= read -r _; do :; done\nexit 0\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let config = SidecarConfig::new(
            script,
            temp.path().to_path_buf(),
            None,
            None,
            temp.path().join("data"),
        );
        let state = BackendState::ready(BackendSidecar::start(config).unwrap());
        let guard = SidecarShutdownGuard(state.sidecar().unwrap());
        assert!(state.backend_url().is_ok());

        // Simulates Tauri's `cleanup_before_exit()` clearing `app.resources_table()`
        // right before Windows NSIS handoff + `std::process::exit(0)`.
        drop(guard);
        assert!(state.backend_url().is_err());

        // Subsequent `RunEvent::Exit` shutdown stays idempotent.
        state.shutdown();
    }
}
