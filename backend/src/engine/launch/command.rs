//! Build a role-bound command without acquiring a worker, changing the
//! process registry or starting the process. The same command is inspected
//! for warm admission and consumed by the cold fallback.
use super::{
    is_source_native_agent, process_control, request_agent_kind, ExecutionFailure, PiRequest,
    PiRole, ACP_COMPILE,
};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
};

pub(super) struct BoundCommand {
    pub(super) command: Command,
    pub(super) rpc_agent: bool,
    pub(super) managed: bool,
}

impl BoundCommand {
    pub(super) fn build(request: &PiRequest<'_>) -> Result<Self, ExecutionFailure> {
        let mut command = executable(request)?;
        // Node Agents working directly in the source preserve host temp variables;
        // private Graph/Planner sessions remain bound to their owned session temp.
        if !is_source_native_agent(request) {
            crate::native::bind_process_paths(&mut command, request.session_dir);
        }
        let rpc_agent = arguments(&mut command, request)?;
        bind_paths(&mut command, request)?;
        let managed = bind_managed_environment(&mut command, request)?;
        process_control::configure_command(&mut command);
        Ok(Self {
            command,
            rpc_agent,
            managed,
        })
    }
}

fn executable(request: &PiRequest<'_>) -> Result<Command, ExecutionFailure> {
    let config = request.config;
    // Production always runs the pinned, Pi^n-owned entrypoint. Persisted
    // legacy command fields cannot select a different engine implementation.
    #[cfg(not(feature = "fixture"))]
    let data_root = crate::workspace::data_root();
    #[cfg(all(
        not(feature = "fixture"),
        any(target_os = "macos", target_os = "linux")
    ))]
    let read_only_data = {
        let needs_sandbox = !is_source_native_agent(request)
            && request.role != PiRole::Planner
            && !crate::path_identity::actual_path(Path::new(&config.repository))
                .ok()
                .zip(crate::path_identity::actual_path(request.cwd).ok())
                .is_some_and(|(source, current)| {
                    crate::path_identity::same_path(&source, &current)
                });
        let active_run = needs_sandbox
            .then(|| {
                request
                    .environment
                    .iter()
                    .find(|(key, _)| *key == "PI_N_ACTIVE_RUN_ID")
                    .map(|(_, id)| id.as_str())
            })
            .flatten();
        if let Some(run_id) = active_run {
            let db = data_root.join("events.sqlite");
            let needs_store =
                data_root.join(crate::attachment_inputs::BUCKET).is_dir() && db.is_file();
            let store = needs_store
                .then(|| crate::store::Store::open_reader(&db))
                .transpose()?;
            let mut dirs = crate::attachment_inputs::read_only_directories_for_run(
                &data_root,
                run_id,
                store.as_ref(),
            )?;
            dirs.extend(crate::hook_resources::run_script_directories(
                &data_root,
                run_id,
                &config.repository,
            )?);
            dirs
        } else {
            Vec::new()
        }
    };
    #[cfg(all(
        not(feature = "fixture"),
        not(any(target_os = "macos", target_os = "linux"))
    ))]
    let read_only_data: Vec<PathBuf> = Vec::new();
    #[cfg(not(feature = "fixture"))]
    let command = crate::native::execution_command_scoped(
        request.role,
        Path::new(&config.repository),
        request.cwd,
        &data_root,
        request.session_dir,
        &read_only_data,
    )?;
    // Process substitution is exclusively a test capability.
    #[cfg(feature = "fixture")]
    let command = {
        #[cfg(windows)]
        let executable = if config.pi_command == "/bin/sh" {
            // Fixture shell scripts need Git for Windows' sh.exe. The POSIX
            // /bin/sh path is not a Windows executable path, even in Git Bash.
            let output = Command::new(crate::native::trusted_git()?)
                .arg("--exec-path")
                .output()
                .map_err(|error| format!("Cannot locate Git for Windows shell: {error}"))?;
            if !output.status.success() {
                return Err("Cannot locate Git for Windows shell".into());
            }
            let exec_dir = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            let root = exec_dir
                .ancestors()
                .nth(3)
                .ok_or("Invalid Git for Windows install path")?;
            let shell = root.join("bin/sh.exe");
            if !shell.is_file() {
                return Err(
                    format!("Git for Windows shell is missing: {}", shell.display()).into(),
                );
            }
            shell
        } else {
            PathBuf::from(&config.pi_command)
        };
        #[cfg(not(windows))]
        let executable = &config.pi_command;
        let mut command = Command::new(executable);
        command.args(&config.pi_args);
        command
    };
    Ok(command)
}

fn arguments(command: &mut Command, request: &PiRequest<'_>) -> Result<bool, ExecutionFailure> {
    let config = request.config;
    // Fixture tests opt in with an explicit marker; existing print-mode fixtures
    // retain their original protocol.
    // RPC's stdin-EOF shutdown exits promptly after agent_settled. Print mode
    // can keep Node's provider handles alive for seconds after the route text.
    let rpc_agent = !cfg!(feature = "fixture")
        || request
            .environment
            .iter()
            .any(|(key, value)| *key == "PI_N_TEST_NODE_RPC" && value == "1");
    // End-to-end tests enter through HTTP, not a hand-built PiRequest.
    #[cfg(all(test, feature = "fixture"))]
    let rpc_agent = rpc_agent || config.pi_args.iter().any(|arg| arg == "--pi-n-test-rpc");
    command.args([
        "--mode",
        if rpc_agent { "rpc" } else { "json" },
        "--no-prompt-templates",
        "--no-themes",
    ]);
    if !rpc_agent {
        command.arg("--print");
    }
    if request.role == PiRole::NodeAgent {
        command.arg(
            if ACP_COMPILE.get().is_none_or(|acp| acp.trust_node_project) {
                "--approve"
            } else {
                "--no-approve"
            },
        );
    } else if request.role == PiRole::Planner {
        command.arg("--no-approve");
    } else {
        // Continuity applies to Merger as an exception, so do not pass --no-extensions here.
        // User extensions/MCP/skills remain excluded at the host launcher boundary.
        command.args(["--no-skills", "--no-approve"]);
    }
    command.args(
        request
            .role
            .tool_args(config.planner_write_tools, request.tools),
    );
    if let Some(_extension) = request.extension {
        #[cfg(feature = "fixture")]
        let extension = _extension.to_str().ok_or("Invalid extension path")?;
        #[cfg(not(feature = "fixture"))]
        let extension_path = {
            if request.role != PiRole::Planner {
                return Err("Only the Pi^n-owned Planner extension may be injected".into());
            }
            let bundled = crate::native::installation_root().join("backend/resources/planner.ts");
            if bundled.is_file() {
                bundled
            } else {
                // Packaged/desktop distributions embed planner.ts in the binary
                // when backend/resources is not shipped alongside resources.
                let session_extension = request.session_dir.join("pi-n-planner.ts");
                crate::path_safety::write_file_no_follow(
                    &session_extension,
                    include_str!("../../../resources/planner.ts").as_bytes(),
                )?;
                session_extension
            }
        };
        #[cfg(not(feature = "fixture"))]
        let extension = extension_path
            .to_str()
            .ok_or("Invalid Planner extension path")?;
        command.args(["--extension", extension, "--no-context-files"]);
    }
    if !config.model.trim().is_empty() {
        command.args(["--model", config.model.as_str()]);
    }
    if let Some(session_id) = request.session_id {
        command.args(["--session-id", session_id]);
    }
    if !request.extra_args.is_empty() {
        command.args(&request.extra_args);
    }
    if let Some(system_prompt) = request.system_prompt {
        let prompt_path = if Path::new(system_prompt).is_file() {
            PathBuf::from(system_prompt)
        } else {
            let path = request.session_dir.join("system-prompt.md");
            crate::path_safety::write_file_no_follow(&path, system_prompt.as_bytes())?;
            path
        };
        command
            .arg(if request.role == PiRole::Merger {
                "--append-system-prompt"
            } else {
                "--system-prompt"
            })
            .arg(crate::native::host_path(&prompt_path));
    }
    let session_dir = request.session_dir;
    command
        .arg("--session-dir")
        .arg(crate::native::host_path(session_dir))
        .current_dir(crate::native::host_path(request.cwd))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(rpc_agent)
}

fn bind_paths(command: &mut Command, request: &PiRequest<'_>) -> Result<(), ExecutionFailure> {
    let config = request.config;
    crate::native::clear_git_environment(command);
    bind_session_environment(command, &request.environment);
    #[cfg(not(feature = "fixture"))]
    if !crate::path_identity::same_path(request.cwd, Path::new(&config.repository)) {
        // Git environment cleanup above must not erase the external project
        // configuration binding or let a caller restore in-project runtime HOME.
        crate::native::bind_workspace_state(command, request.cwd)?;
    }
    // Runtime-owned bytecode policy. Applied after caller-supplied bindings so a
    // project/launch variable cannot re-enable interpreter caches inside the
    // project tree.
    command.env("PYTHONDONTWRITEBYTECODE", "1");
    // The host owns the instance identity. Never inherit another agent's role
    // or directory mapping from the parent process or role-specific overrides.
    command.env(
        "PI_N_MODE",
        match request.role {
            PiRole::Planner => "planner",
            PiRole::NodeAgent => "node",
            PiRole::Merger => "merger",
        },
    );
    if request.role == PiRole::Planner
        || (request.role == PiRole::NodeAgent && request_agent_kind(request) == Some("node"))
    {
        command.env(
            "PI_N_ISOLATE_PARALLEL_NODES",
            config.isolate_parallel_nodes.to_string(),
        );
    } else {
        command.env_remove("PI_N_ISOLATE_PARALLEL_NODES");
    }
    if request.role == PiRole::Planner {
        command.env("PI_N_FEEDBACK_ENABLED", config.feedback_enabled.to_string());
    }
    #[cfg(not(feature = "fixture"))]
    {
        let graph = !crate::path_identity::same_path(
            &request.cwd.canonicalize().map_err(|e| e.to_string())?,
            &Path::new(&config.repository)
                .canonicalize()
                .map_err(|e| e.to_string())?,
        );
        command.env(
            "PI_N_EXECUTION_KIND",
            if graph { "graph" } else { "source" },
        );
        command.env("PI_N_SOURCE_ALIAS", &config.repository);
    }
    command.env(
        "PI_N_WORKSPACE_ROOT",
        crate::path_identity::actual_path(request.cwd).or_else(|_| {
            request
                .cwd
                .canonicalize()
                .map_err(|error| error.to_string())
        })?,
    );
    let original_path = Path::new(if config.repository.trim().is_empty() {
        request.cwd.as_os_str()
    } else {
        config.repository.as_ref()
    });
    let original_root = crate::path_identity::actual_path(original_path).or_else(|_| {
        original_path
            .canonicalize()
            .map_err(|error| error.to_string())
    })?;
    command.env(
        "PI_N_SOURCE_CASE_INSENSITIVE",
        if crate::path_identity::case_insensitive_volume(&original_root) {
            "1"
        } else {
            "0"
        },
    );
    command.env("PI_N_ORIGINAL_ROOT", original_root);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(())
}

fn bind_managed_environment(
    command: &mut Command,
    request: &PiRequest<'_>,
) -> Result<bool, ExecutionFailure> {
    let config = request.config;
    let session_dir = request.session_dir;
    // Node Agents and publication/Git Mergers use the same validated native
    // launch boundary when a managed environment is available.
    let managed = matches!(request.role, PiRole::NodeAgent | PiRole::Merger)
        && config.environment.is_some()
        && request
            .environment
            .iter()
            .any(|(key, _)| *key == "PI_N_ENVIRONMENT_DATA")
        && request
            .environment
            .iter()
            .any(|(key, _)| *key == "PI_N_NODE_EXECUTION_ID");
    if managed {
        let environment = config
            .environment
            .as_ref()
            .ok_or("Missing managed launch policy")?;
        let data = request
            .environment
            .iter()
            .find(|(key, _)| *key == "PI_N_ENVIRONMENT_DATA")
            .map(|(_, value)| PathBuf::from(value))
            .ok_or("Missing environment data binding")?;
        let execution = request
            .environment
            .iter()
            .find(|(key, _)| *key == "PI_N_NODE_EXECUTION_ID")
            .map(|(_, value)| value.as_str())
            .ok_or("Missing managed execution identity")?;
        let run = request
            .cwd
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .ok_or("Missing native Run layout")?;
        let store = crate::environment::Environments::new(&data, run, environment)?;
        // The owning native writer validated live/stored bytes during prepare.
        // Bind that sealed generation; do not hash the whole environment again.
        let input = store.load_record_metadata(execution, "before")?;
        crate::environment::bind_command(
            command,
            &data,
            run,
            environment,
            &input,
            request.cwd,
            session_dir,
        )?;
    }
    Ok(managed)
}

// The backend can itself be started by a Pi tool or an idle command worker.
// Never let that parent's session, command target or Planner endpoint select
// the new execution. Install this request's bindings after clearing the old ones.
pub(in crate::engine) fn bind_session_environment(
    command: &mut std::process::Command,
    environment: &[(&str, String)],
) {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SessionEnvironment {
        task: Vec<String>,
        clear_only: Vec<String>,
    }
    static KEYS: OnceLock<SessionEnvironment> = OnceLock::new();
    let keys = KEYS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../engine/session-environment.json"))
            .expect("Invalid session environment keys")
    });
    for key in &keys.task {
        command.env_remove(key);
    }
    for (key, value) in environment {
        command.env(key, value);
    }
    for key in &keys.clear_only {
        command.env_remove(key);
    }
}
