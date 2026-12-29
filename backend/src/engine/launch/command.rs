//! Build a role-bound command without acquiring a worker, changing the
//! process registry or starting the process. The same command is inspected
//! for warm admission and consumed by the cold fallback.
use super::{
    is_source_native_agent, process_control, AgentKind, ExecutionFailure, PiRequest,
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
        Self::prepare(request, None)
    }

    fn prepare(request: &PiRequest<'_>, restore: Option<(&Path, bool)>) -> Result<Self, ExecutionFailure> {
        let mut command = executable(request)?;
        // Node Agents working directly in the source preserve host temp variables;
        // private Graph/Planner sessions remain bound to their owned session temp.
        if !is_source_native_agent(request) {
            crate::native::bind_process_paths(&mut command, request.session_dir);
        }
        if restore.is_none() && request.role == PiRole::Planner
            && ACP_COMPILE.get().is_some_and(|policy| policy.planner_mcp.is_some())
        {
            command.arg("--pi-n-planner-mcp");
        }
        if let Some((_, between_attempts)) = restore {
            command.arg(if between_attempts { "--pi-n-between-attempts" } else { "--pi-n-resident" });
        }
        let rpc_agent = arguments(&mut command, request, restore.map(|(file, _)| file))?;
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

#[cfg(not(feature = "fixture"))]
pub(in crate::engine) fn restored(request: &PiRequest<'_>, file: &Path, between_attempts: bool) -> Result<Command, String> {
    let mut bound = BoundCommand::prepare(request, Some((file, between_attempts))).map_err(|e| e.to_string())?;
    if request.role == PiRole::Planner { bound.command.arg("--no-context-files"); }
    Ok(bound.command)
}

fn executable(request: &PiRequest<'_>) -> Result<Command, ExecutionFailure> {
    let config = request.config;
    #[cfg(not(feature = "fixture"))]
    let data_root = crate::workspace::data_root();
    #[cfg(all(
        not(feature = "fixture"),
        any(target_os = "macos", target_os = "linux")
    ))]
    let read_only_data = {
        let needs_sandbox = !is_source_native_agent(request)
            && request.role != PiRole::Planner
            && !crate::path_identity::actual_path(Path::new(config.repository()))
                .ok()
                .zip(crate::path_identity::actual_path(request.cwd).ok())
                .is_some_and(|(source, current)| {
                    crate::path_identity::same_path(&source, &current)
                });
        let active_run = request.binding.run_id.as_deref().filter(|_| needs_sandbox);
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
                config.repository(),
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
        Path::new(config.repository()),
        request.cwd,
        &data_root,
        request.session_dir,
        &read_only_data,
    )?;
    // Process substitution is exclusively a test capability.
    #[cfg(feature = "fixture")]
    let command = {
        #[cfg(windows)]
        let executable = if config.pi_command() == "/bin/sh" {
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
            PathBuf::from(config.pi_command())
        };
        #[cfg(not(windows))]
        let executable = config.pi_command();
        let mut command = Command::new(executable);
        command.args(config.pi_args());
        command
    };
    Ok(command)
}

fn arguments(command: &mut Command, request: &PiRequest<'_>, file: Option<&Path>) -> Result<bool, ExecutionFailure> {
    let config = request.config;
    // RPC's stdin-EOF shutdown exits promptly after agent_settled. Print mode
    // can keep Node's provider handles alive for seconds after the route text.
    #[cfg(not(feature = "fixture"))]
    let rpc_agent = true;
    #[cfg(feature = "fixture")]
    let rpc_agent = request.binding.test_environment.iter()
        .any(|(key, value)| *key == "PI_N_TEST_NODE_RPC" && value == "1");
    // End-to-end tests enter through HTTP, not a hand-built PiRequest.
    #[cfg(all(test, feature = "fixture"))]
    let rpc_agent = rpc_agent || config.pi_args().iter().any(|arg| arg == "--pi-n-test-rpc");
    command.args([
        "--mode",
        if rpc_agent { "rpc" } else { "json" },
        "--no-prompt-templates",
        "--no-themes",
    ]);
    if !rpc_agent {
        command.arg("--print");
        // Scripted fixture actuators receive plain text rather than RPC.
        #[cfg(feature = "fixture")]
        if let super::ExecutionInput::PlannerTurn { turn_id, .. }
            | super::ExecutionInput::PlannerReview { turn_id, .. }
            | super::ExecutionInput::MergerTurn { turn_id, .. } = request.task
        {
            command.env("PI_N_FIXTURE_TURN_ID", turn_id);
        }
    }
    if request.role == PiRole::Merger {
        // Continuity applies to Merger as an exception, so do not pass --no-extensions here.
        // User extensions/MCP/skills remain excluded at the host launcher boundary.
        command.args(["--no-skills", "--no-context-files"]);
    }
    command.args(request.role.tool_args(request.tools));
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
    if !config.model().trim().is_empty() {
        command.args(["--model", config.model()]);
    }
    if let Some(file) = file {
        command.arg("--session").arg(crate::native::host_path(file));
    } else if let Some(session_id) = request.session_id {
        command.args(["--session-id", session_id]);
    }
    if let Some(level) = request.thinking {
        command.args(["--thinking", level]);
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

// Identity travels from the admitted request to the pipe in one direction.
// A parked worker keeps its environment, while its next turn gets a new binding.
fn bind_worker(command: &mut Command, request: &PiRequest<'_>) -> Result<(), ExecutionFailure> {
    let binding = &request.binding;
    #[cfg(any(test, feature = "fixture"))]
    let overrides = binding.test_environment.as_slice();
    #[cfg(not(any(test, feature = "fixture")))]
    let overrides = &[];
    let trusted = ACP_COMPILE.get().is_none_or(|policy| policy.trust_project);
    bind_session(command, request.role, trusted.then_some(request.cwd), overrides);
    if let Some(run) = &binding.run_id {
        command.env("PI_N_ACTIVE_RUN_ID", run);
    }
    if let Some(id) = &binding.execution_id {
        command.env("PI_N_NODE_EXECUTION_ID", id);
    }
    if let Some(kind) = binding.agent_kind {
        command.env("PI_N_AGENT_KIND", kind.as_str());
        command.env("PI_N_FEEDBACK_SOURCE", binding.feedback_source.to_string());
    }
    if let Some(root) = &binding.data_root {
        command.env("PI_N_ENVIRONMENT_DATA", root);
    }
    // Merger commands stage against the graph index, including repair turns.
    if let Some(dir) = &binding.git_dir {
        command.env("GIT_DIR", crate::native::host_path(dir));
        command.env("GIT_WORK_TREE", crate::native::host_path(request.cwd));
    }
    if let Some(planner) = &binding.planner {
        command.env("PI_N_PLANNER_RUN_ID", planner.revision_run_id.as_deref().unwrap_or_default());
        command.env("PI_N_GRAPH_PATH", &planner.graph_path);
        command.env("PI_N_COMPILER_PATH", std::env::current_exe().map_err(|e| e.to_string())?);
        command.env("PI_N_UNREMOVABLE_NODES",
            serde_json::to_string(&planner.unremovable_nodes).map_err(|e| e.to_string())?);
        if let Some((url, token)) = &planner.rpc {
            command.env("PI_N_PLANNER_RPC_URL", url);
            command.env("PI_N_PLANNER_RPC_TOKEN", token);
        }
    }
    Ok(())
}

fn bind_paths(command: &mut Command, request: &PiRequest<'_>) -> Result<(), ExecutionFailure> {
    let config = request.config;
    crate::native::clear_git_environment(command);
    bind_worker(command, request)?;
    // The launch, not a caller-supplied environment value, selects the
    // context policy. The actual continuation still requires a typed input.
    command.env("PI_N_CONTINUE_INTERRUPTED", matches!(request.task, super::ExecutionInput::Continue).to_string());
    #[cfg(not(feature = "fixture"))]
    if !crate::path_identity::same_path(request.cwd, Path::new(config.repository())) {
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
    // A Direct launch carries no graph settings, including on a restored
    // or promoted host. A graph worker owns the decision frozen on its Job.
    if request.role == PiRole::Planner {
        let isolation = config.graph_isolation().ok_or("Missing Planner workspace policy")?;
        let feedback = config.planner_feedback().ok_or("Missing Planner feedback policy")?;
        command.env("PI_N_ISOLATED_WORKSPACES_ENABLED", isolation.to_string());
        command.env("PI_N_FEEDBACK_ENABLED", feedback.to_string());
    } else if request.role == PiRole::NodeAgent && request.binding.agent_kind == Some(AgentKind::Node) {
        let isolation = request.binding.isolated_workspaces_enabled
            .or_else(|| config.graph_isolation())
            .ok_or("Missing graph worker workspace policy")?;
        command.env("PI_N_ISOLATED_WORKSPACES_ENABLED", isolation.to_string());
    }
    #[cfg(not(feature = "fixture"))]
    {
        let graph = !crate::path_identity::same_path(
            &request.cwd.canonicalize().map_err(|e| e.to_string())?,
            &Path::new(config.repository())
                .canonicalize()
                .map_err(|e| e.to_string())?,
        );
        command.env(
            "PI_N_EXECUTION_KIND",
            if graph { "graph" } else { "source" },
        );
        command.env("PI_N_SOURCE_ALIAS", config.repository());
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
    let original_path = Path::new(if config.repository().trim().is_empty() {
        request.cwd.as_os_str()
    } else {
        config.repository().as_ref()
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
    let (Some(environment), Some(data), Some(execution)) = (
        config.environment(), request.binding.data_root.as_deref(),
        request.binding.execution_id.as_deref(),
    ) else { return Ok(false) };
    if request.role == PiRole::Planner { return Ok(false); }
    let run = request
        .cwd
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .ok_or("Missing native Run layout")?;
    let store = crate::environment::Environments::new(data, run, environment)?;
    // The owning native writer validated live/stored bytes during prepare.
    // Bind that sealed generation; do not hash the whole environment again.
    let input = store.load_record_metadata(execution, "before")?;
    crate::environment::bind_command(
        command,
        data,
        run,
        environment,
        &input,
        request.cwd,
        session_dir,
    )?;
    Ok(true)
}

/// Apply project grants only after clearing the parent session. Home can have
/// a fallback cwd without a selected project, so never infer trust from cwd.
pub(in crate::engine) fn bind_session(
    command: &mut Command,
    role: PiRole,
    trusted_project: Option<&Path>,
    overrides: &[(&str, String)],
) {
    bind_session_environment(command, overrides);
    let project = trusted_project.filter(|path| !path.as_os_str().is_empty());
    let approve = role == PiRole::NodeAgent && project.is_some();
    command.arg(if approve { "--approve" } else { "--no-approve" });
    // Planner may load this project's MCP servers without approving extensions.
    if let (PiRole::Planner, Some(root)) = (role, project) {
        command.env("PI_N_PLANNER_MCP_ROOT", crate::native::host_path(root));
    }
}

// The backend can itself be started by a Pi tool or an idle command worker.
// Never let that parent's session, command target or Planner endpoint select
// the new execution. Install this request's bindings after clearing the old ones.
pub(crate) fn bind_session_environment(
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
    command.env("PI_N_EXECUTION_CONTRACT", crate::execution_contract::binding());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{ExecutionBinding, PlannerBinding};

    #[test]
    fn untrusted_and_unbound_sessions_never_inherit_project_grants() {
        for role in [PiRole::Planner, PiRole::NodeAgent, PiRole::Merger] {
            for project in [None, Some(Path::new(""))] {
                let mut command = Command::new("unused");
                command.env("PI_N_PLANNER_MCP_ROOT", "outer");
                bind_session(&mut command, role, project, &[]);
                assert!(command.get_args().eq(["--no-approve"]));
                assert!(!command.get_envs().any(|(key, value)| key == "PI_N_PLANNER_MCP_ROOT" && value.is_some()));
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn planner_mcp_uses_the_child_process_spelling_of_the_selected_project() {
        let mut command = Command::new("unused");
        let project = Path::new(r"\\?\C:\project");
        bind_session(&mut command, PiRole::Planner, Some(project), &[]);
        assert!(command.get_args().eq(["--no-approve"]));
        let root = command.get_envs().find(|(key, _)| *key == "PI_N_PLANNER_MCP_ROOT").unwrap().1;
        assert_eq!(root, Some(std::ffi::OsStr::new(r"C:\project")));
    }

    #[test]
    fn direct_worker_does_not_inherit_graph_switches_and_compile_keeps_its_policy() {
        use crate::model::{Config, DirectConfig, ExecutionConfig};

        let root = tempfile::tempdir().unwrap();
        let config = Config {
            repository: root.path().to_string_lossy().into_owned(),
            feedback_enabled: true,
            isolated_workspaces_enabled: true,
            ..Default::default()
        };
        let direct = DirectConfig::from(&config);
        let worker = ExecutionConfig::from(&direct);
        let graph = ExecutionConfig::from(&config);
        let mut request = PiRequest {
            role: PiRole::NodeAgent,
            config: &worker,
            cwd: root.path(),
            task: "work".into(),
            session_dir: root.path(),
            session_id: None, extension: None, tools: None, thinking: None,
            binding: ExecutionBinding { agent_kind: Some(AgentKind::Serial), ..Default::default() },
            system_prompt: None, images: None,
        };
        let inspect = |request: &PiRequest<'_>| {
            request.binding.validate(request.role).unwrap();
            let mut child = Command::new("unused");
            child.env("PI_N_FEEDBACK_ENABLED", "parent");
            child.env("PI_N_ISOLATED_WORKSPACES_ENABLED", "parent");
            bind_paths(&mut child, request).unwrap();
            child.get_envs().filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_str()?.to_owned())))
                .collect::<std::collections::HashMap<_, _>>()
        };
        let env = inspect(&request);
        assert_eq!(env["PI_N_AGENT_KIND"], "serial");
        assert!(!env.contains_key("PI_N_FEEDBACK_ENABLED"));
        assert!(!env.contains_key("PI_N_ISOLATED_WORKSPACES_ENABLED"));
        request.binding.isolated_workspaces_enabled = Some(false);
        assert!(request.binding.validate(request.role).is_err());

        request.config = &graph;
        request.binding.agent_kind = Some(AgentKind::Node);
        for isolation in [false, true] {
            request.binding.isolated_workspaces_enabled = Some(isolation);
            let env = inspect(&request);
            assert_eq!(env["PI_N_ISOLATED_WORKSPACES_ENABLED"], isolation.to_string());
            assert!(!env.contains_key("PI_N_FEEDBACK_ENABLED"));
        }

        request.config = &config;
        request.role = PiRole::Planner;
        request.binding = Default::default();
        let env = inspect(&request);
        assert_eq!(env["PI_N_ISOLATED_WORKSPACES_ENABLED"], "true");
        assert_eq!(env["PI_N_FEEDBACK_ENABLED"], "true");
    }

    #[test]
    fn typed_launch_binding_owns_worker_identity_and_options() {
        let config: crate::model::Config = serde_json::from_value(serde_json::json!({
            "repository":".", "model":"p/m"
        })).unwrap();
        let mut request = PiRequest {
            role: PiRole::NodeAgent,
            config: &config,
            cwd: Path::new("."),
            task: "task".into(),
            session_dir: Path::new("session"),
            session_id: Some("session"),
            extension: None,
            tools: None,
            thinking: Some("medium"),
            binding: ExecutionBinding {
                run_id: Some("run".into()),
                execution_id: Some("attempt".into()),
                agent_kind: Some(AgentKind::Serial),
                feedback_source: true,
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        };
        let inspect = |r: &PiRequest<'_>| {
            r.binding.validate(r.role).unwrap();
            let mut command = Command::new("unused");
            arguments(&mut command, r, None).unwrap();
            bind_worker(&mut command, r).unwrap();
            let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap().to_owned()).collect();
            let env = command.get_envs().filter_map(|(k,v)| Some((k.to_str()?.to_owned(), v?.to_str()?.to_owned())))
                .collect::<std::collections::HashMap<_, _>>();
            (args, env)
        };
        let (args, env) = inspect(&request);
        assert!(args.windows(2).any(|pair| pair == ["--thinking", "medium"]));
        assert_eq!(env["PI_N_NODE_EXECUTION_ID"], "attempt");
        assert_eq!(env["PI_N_ACTIVE_RUN_ID"], "run");
        assert_eq!(env["PI_N_FEEDBACK_SOURCE"], "true");
        assert_eq!(env["PI_N_AGENT_KIND"], "serial");
        assert!(args.iter().any(|arg| arg == "--approve"));
        assert!(!env.contains_key("PI_N_PLANNER_MCP_ROOT"));
        request.role = PiRole::Planner;
        assert!(request.binding.validate(request.role).is_err());
        request.binding = ExecutionBinding {
            run_id: Some("run".into()),
            planner: Some(PlannerBinding {
                revision_run_id: Some("revision".into()),
                graph_path: "draft.json".into(),
                unremovable_nodes: vec!["locked".into()],
                rpc: None,
            }),
            ..Default::default()
        };
        let (args, env) = inspect(&request);
        assert!(args.iter().any(|arg| arg == "--no-approve"));
        assert_eq!(env["PI_N_PLANNER_MCP_ROOT"], ".");
        assert_eq!(env["PI_N_PLANNER_RUN_ID"], "revision");
        assert_eq!(env["PI_N_GRAPH_PATH"], "draft.json");
        assert_eq!(env["PI_N_UNREMOVABLE_NODES"], r#"["locked"]"#);
        assert!(!env.contains_key("PI_N_NODE_EXECUTION_ID"));
        request.role = PiRole::Merger;
        assert!(request.binding.validate(request.role).is_err());
        request.binding = Default::default();
        let (args, env) = inspect(&request);
        assert!(!env.contains_key("PI_N_PLANNER_MCP_ROOT"));
        assert_eq!(args.iter().filter(|arg| *arg == "--no-context-files").count(), 1);
    }
}
