//! Foreground scripts run once per admitted event, before its coding agent wakes.
use super::output::{self, Kind};
use crate::process_control;
use serde::Serialize;
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct ScriptResult {
    path: String,
    program: String,
    args: Vec<String>,
    cwd: String,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    stderr_truncated: bool,
    error: Option<String>,
}

pub(super) fn program(cwd: &Path, name: &str, args: &[String]) -> Result<Command, String> {
    let path = Path::new(name);
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    // A configured program may name a script file (`scripts/run.py`). Run it
    // through its interpreter; Windows cannot execute a script as a bare exe.
    let is_script = matches!(
        extension.as_str(),
        "js" | "cjs" | "mjs" | "py" | "sh" | "bash" | "ps1"
    );
    let joined = crate::native::host_path(&cwd.join(path));
    let project_path = path.is_absolute() || path.components().count() > 1;
    let mut cmd = if is_script && (project_path || joined.is_file()) {
        command(&joined)?
    } else if project_path {
        Command::new(joined)
    } else {
        Command::new(path)
    };
    cmd.args(args);
    Ok(cmd)
}

#[cfg(windows)]
fn windows_powershell() -> std::path::PathBuf {
    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    root.join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

pub(super) fn command(path: &Path) -> Result<Command, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Let an executable script select its own interpreter via its shebang.
        if path
            .metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
        {
            return Ok(Command::new(path));
        }
    }
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut command = match extension.as_str() {
        // Trusted Node, not a business-PATH `node`.
        "js" | "cjs" | "mjs" => Command::new(crate::native::trusted_node()?),
        "py" if cfg!(windows) => Command::new("python"),
        "py" => Command::new("python3"),
        // Git for Windows' own Bash, never the System32 WSL launcher.
        "sh" | "bash" if cfg!(windows) => Command::new(crate::native::trusted_git_bash()?),
        "sh" => Command::new("sh"),
        "bash" => Command::new("bash"),
        #[cfg(windows)]
        "ps1" => {
            let mut cmd = Command::new(windows_powershell());
            // A fresh Windows default policy is Restricted; bypass it for this
            // single invocation without changing machine policy.
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ]);
            cmd
        }
        #[cfg(not(windows))]
        "ps1" => {
            let mut cmd = Command::new("pwsh");
            cmd.args(["-NoProfile", "-NonInteractive", "-File"]);
            cmd
        }
        _ => return Ok(Command::new(path)),
    };
    // A redirected Python stdin can default to the Windows system code page.
    // The event and any JSON reply on our pipes are always UTF-8.
    if extension == "py" {
        command.env("PYTHONIOENCODING", "utf-8");
    }
    command.arg(path);
    Ok(command)
}

// Drain both pipes concurrently. Large data is spooled while the process runs;
// only complete, unmodified JSON can decide whether to deliver an instruction.
struct Capture(mpsc::Receiver<Result<(String, bool), String>>);

impl Capture {
    fn start(pipe: impl Read + Send + 'static, directory: &Path, kind: Kind) -> Self {
        let directory = directory.to_owned();
        let (tx, done) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(output::capture(pipe, &directory, kind));
        });
        Self(done)
    }

    fn finish(self) -> (String, bool, Option<String>) {
        match self.0.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok((text, truncated))) => (text, truncated, None),
            Ok(Err(e)) => (String::new(), true, Some(e)),
            Err(e) => (
                String::new(),
                true,
                Some(format!("Output capture did not finish: {e}")),
            ),
        }
    }
}

fn execute(
    mut command: Command,
    context: &Context<'_>,
    timeout: Duration,
    kind: Kind,
    result: &mut ScriptResult,
) -> Result<(), String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process_control::configure_command(&mut command);
    let (mut child, tree) = process_control::spawn_tracked(&mut command, None)?;
    let stdout = Capture::start(child.stdout.take().unwrap(), context.directory, kind);
    let err_kind = if matches!(kind, Kind::Control) {
        Kind::Diagnostic
    } else {
        Kind::Command
    };
    let stderr = Capture::start(child.stderr.take().unwrap(), context.directory, err_kind);
    let mut stdin = child.stdin.take().unwrap();
    let event = context.event.to_owned();
    thread::spawn(move || {
        // Scripts are free to finish without consuming the event.
        let _ = writeln!(stdin, "{event}");
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Err(e) => break Err(e.to_string()),
            Ok(None) if Instant::now() >= deadline => {
                break Err(format!("Script timed out after {timeout:?}"))
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
        }
    };
    tree.mark_reaped_if_empty();
    tree.terminate();
    if status.is_err() {
        let _ = child.wait();
    }
    let mut errors = Vec::new();
    match status {
        Ok(status) => {
            result.exit_code = status.code();
            if !status.success() {
                errors.push(format!("Script failed ({status})"));
            }
        }
        Err(error) => errors.push(error),
    }
    let (out, out_truncated, out_error) = stdout.finish();
    let (err, err_truncated, err_error) = stderr.finish();
    result.stdout = out;
    result.stderr = err;
    result.stdout_truncated = out_truncated;
    result.stderr_truncated = err_truncated;
    errors.extend(out_error);
    errors.extend(err_error);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("\n"))
    }
}

pub(super) struct Context<'a> {
    pub project: &'a str,
    pub directory: &'a Path,
    pub event: &'a str,
    pub source_log: Option<&'a (std::path::PathBuf, u64)>,
}

impl Context<'_> {
    fn configure(&self, command: &mut Command) {
        command
            .current_dir(self.project)
            .env("PI_N_PROJECT", self.project)
            .env("PI_N_HOOK_DIR", crate::native::host_path(self.directory))
            .env(
                "PI_N_LOCAL_DATA",
                crate::native::host_path(&self.directory.join("localData")),
            )
            .env_remove("PI_N_HOOK_URL")
            .env_remove("PI_N_HOOK_TOKEN")
            .env_remove("PI_N_SOURCE_LOG")
            .env_remove("PI_N_SOURCE_LOG_BYTES");
        if let Some((path, end)) = self.source_log {
            command
                .env("PI_N_SOURCE_LOG", path)
                .env("PI_N_SOURCE_LOG_BYTES", end.to_string());
        }
    }

    pub(super) fn output(
        &self,
        program: &str,
        args: &[String],
        timeout: Duration,
    ) -> Result<String, String> {
        self.command_output(program, args, timeout, Kind::Command)
    }

    pub(super) fn handler_command(
        &self,
        program: &str,
        args: &[String],
        timeout: Duration,
    ) -> Result<String, String> {
        self.command_output(program, args, timeout, Kind::Control)
    }

    fn command_output(
        &self,
        name: &str,
        args: &[String],
        timeout: Duration,
        kind: Kind,
    ) -> Result<String, String> {
        let mut cmd = program(Path::new(self.project), name, args)?;
        self.configure(&mut cmd);
        let mut result = ScriptResult::default();
        execute(cmd, self, timeout, kind, &mut result)?;
        Ok(result.stdout)
    }

    pub(super) fn run(&self, script: &str) -> serde_json::Value {
        serde_json::json!(self.invoke(script, Kind::Command))
    }

    pub(super) fn script_output(&self, script: &str) -> Result<String, String> {
        let result = self.invoke(script, Kind::Control);
        if let Some(error) = result.error {
            return Err(error);
        }
        Ok(result.stdout)
    }

    fn invoke(&self, script: &str, kind: Kind) -> ScriptResult {
        let path = crate::native::host_path(&self.directory.join(script));
        let mut command = match command(&path) {
            Ok(command) => command,
            Err(error) => {
                return ScriptResult {
                    path: path.to_string_lossy().into_owned(),
                    error: Some(error),
                    ..ScriptResult::default()
                };
            }
        };
        self.configure(&mut command);
        let mut result = ScriptResult {
            path: path.to_string_lossy().into_owned(),
            program: command.get_program().to_string_lossy().into_owned(),
            args: command
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect(),
            cwd: self.project.into(),
            ..ScriptResult::default()
        };
        result.error = if path.is_file() {
            execute(command, self, TIMEOUT, kind, &mut result).err()
        } else {
            Some("Trigger script is missing or is not a regular file".into())
        };
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_pipe_python_scripts_use_utf8_for_redirected_io() {
        let python = command(Path::new("scripts/receive.py")).unwrap();
        assert!(python.get_envs().any(|(key, value)| {
            key == "PYTHONIOENCODING" && value.is_some_and(|encoding| encoding == "utf-8")
        }));
    }

    #[cfg(windows)]
    #[test]
    fn windows_scripts_resolve_trusted_interpreters_and_powershell_bypass() {
        let bash = command(Path::new("hook.sh")).unwrap();
        let shell = bash.get_program().to_string_lossy().to_ascii_lowercase();
        assert!(shell.contains("bash.exe"), "{shell}");
        assert!(!shell.contains("system32"), "must not use the WSL launcher: {shell}");

        let ps = command(Path::new("hook.ps1")).unwrap();
        let args: Vec<String> = ps
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "-ExecutionPolicy" && pair[1] == "Bypass"),
            "{args:?}"
        );

        let node = command(Path::new("hook.mjs")).unwrap();
        assert!(node
            .get_program()
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with("node.exe"));

        // A configured script program runs through its interpreter, not as an exe.
        let routed = program(Path::new("C:/project"), "scripts/run.py", &[]).unwrap();
        assert!(routed
            .get_program()
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("python"));
        assert!(routed
            .get_args()
            .any(|arg| arg.to_string_lossy().ends_with("run.py")));
    }

    #[test]
    fn project_hook_trigger_script_bounds_output_and_reports_timeout() {
        let mut command = Command::new("node");
        command.args(["-e", "process.stdout.write('x'.repeat(100000)); process.stderr.write('failed'); setInterval(()=>{},1000)"]);
        let mut result = ScriptResult::default();
        let dir = tempfile::tempdir().unwrap();
        let context = Context {
            project: dir.path().to_str().unwrap(),
            directory: dir.path(),
            event: "{}",
            source_log: None,
        };
        let error = execute(
            command,
            &context,
            Duration::from_secs(2),
            Kind::Command,
            &mut result,
        )
        .unwrap_err();
        assert!(error.contains("timed out"));
        assert_eq!(result.stdout.len(), output::COMMAND);
        assert!(result.stdout.contains("grep: "));
        assert!(result.stdout_truncated);
        assert_eq!(result.stderr, "failed");
        assert!(!result.stderr_truncated);
        assert_eq!(result.exit_code, None);
    }
}
