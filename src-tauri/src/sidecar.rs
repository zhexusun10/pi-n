//! Owned Pi^n backend child-process supervisor.
//!
//! Launches the compiled `pi-n` binary in `--desktop-sidecar` dynamic-port
//! mode, reads the machine-readable stdout readiness handshake with bounded
//! timeout and early-exit diagnostics, and shuts down cleanly by closing stdin
//! before falling back to bounded force-termination.
use crate::paths::{build_fallback_path, path_env_key};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    ffi::OsString,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

// The shell embeds the expected binding; never learn it from the child.
pub const EXPECTED_API_MEDIA_TYPE: &str = include_str!("../../api-contract.lock");

pub const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const STDERR_RING_MAX_LINES: usize = 80;
const STDERR_RING_MAX_BYTES: usize = 16 * 1024;
const MAX_STDERR_LINE_BYTES: usize = 8 * 1024;
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const FORCE_EXIT_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Debug)]
pub struct SidecarConfig {
    pub backend_executable: PathBuf,
    pub installation_root: PathBuf,
    pub bundled_node: Option<PathBuf>,
    pub trusted_git: Option<PathBuf>,
    pub managed_git_path: Option<PathBuf>,
    pub base_path: Option<OsString>,
    pub data_dir: PathBuf,
    pub startup_timeout: Duration,
    pub shutdown_timeout: Duration,
    pub extra_args: Vec<String>,
    pub extra_env: Vec<(String, String)>,
}

impl SidecarConfig {
    pub fn new(
        backend_executable: PathBuf,
        installation_root: PathBuf,
        bundled_node: Option<PathBuf>,
        trusted_git: Option<PathBuf>,
        data_dir: PathBuf,
    ) -> Self {
        Self {
            backend_executable,
            installation_root,
            bundled_node,
            trusted_git,
            managed_git_path: None,
            base_path: None,
            data_dir,
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            shutdown_timeout: DEFAULT_SHUTDOWN_TIMEOUT,
            extra_args: Vec::new(),
            extra_env: Vec::new(),
        }
    }
}

/// IPC failure identity is assigned by the process owner, before appending
/// arbitrary diagnostics from the child's stderr.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackendErrorKind {
    NotReady,
    ReadinessTimeout,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BackendError {
    pub kind: BackendErrorKind,
    pub message: String,
}

impl BackendError {
    pub(crate) fn closed(message: impl Into<String>) -> Self {
        Self {
            kind: BackendErrorKind::Closed,
            message: message.into(),
        }
    }

    pub(crate) fn shutdown() -> Self {
        Self::closed("Pi^n backend has already shut down.")
    }
}

// Preparation and OS errors do not prove the process has exited.
impl From<String> for BackendError {
    fn from(message: String) -> Self {
        Self {
            kind: BackendErrorKind::NotReady,
            message,
        }
    }
}

impl From<&str> for BackendError {
    fn from(message: &str) -> Self {
        Self::from(message.to_owned())
    }
}

impl std::fmt::Display for BackendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BackendError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadyInfo {
    pub port: u16,
    pub base_url: String,
    pub data_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyMessage {
    #[serde(rename = "type")]
    kind: String,
    port: u16,
    data_dir: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShutdownKind {
    AlreadyStopped,
    Graceful,
    Forced,
}

struct StderrBuffer {
    lines: VecDeque<String>,
    total_bytes: usize,
}

impl StderrBuffer {
    fn new() -> Self {
        Self {
            lines: VecDeque::new(),
            total_bytes: 0,
        }
    }

    fn push(&mut self, mut line: String) {
        // Lossy UTF-8 decoding can expand a full line beyond the ring limit.
        // Keep its tail and leave room for a following diagnostic.
        if line.len() > MAX_STDERR_LINE_BYTES {
            let start = line.ceil_char_boundary(line.len() - MAX_STDERR_LINE_BYTES);
            line.drain(..start);
        }
        self.total_bytes += line.len();
        self.lines.push_back(line);
        while self.lines.len() > STDERR_RING_MAX_LINES || self.total_bytes > STDERR_RING_MAX_BYTES {
            if let Some(removed) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            } else {
                break;
            }
        }
    }

    fn snapshot(&self) -> String {
        self.lines
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n")
    }
}

enum StdoutEvent {
    Ready(ReadyInfo),
    InvalidLine(String),
    ReadFailed(io::Error),
    Closed,
}

#[cfg(windows)]
struct SidecarJobObject {
    _handle: std::os::windows::io::OwnedHandle,
}

#[cfg(windows)]
impl SidecarJobObject {
    fn assign_child(child: &Child) -> Result<Self, String> {
        use std::{
            ffi::c_void,
            mem::size_of,
            os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
            ptr,
        };
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let failed = |action: &str| {
            let error = io::Error::last_os_error();
            format!("Cannot {action} Windows Job Object for the Pi^n backend: {error}")
        };
        unsafe {
            let job = CreateJobObjectW(ptr::null(), ptr::null());
            if job.is_null() {
                return Err(failed("create"));
            }
            let handle = OwnedHandle::from_raw_handle(job);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                return Err(failed("configure"));
            }
            if AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
                return Err(failed("assign"));
            }
            Ok(Self { _handle: handle })
        }
    }
}

struct OwnedChild {
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<SidecarJobObject>,
}

impl OwnedChild {
    fn new(child: Child) -> Self {
        Self {
            #[cfg(windows)]
            job: None,
            child: Some(child),
        }
    }

    #[cfg(windows)]
    fn attach_and_resume(
        &mut self,
        attach: impl FnOnce(&Child) -> Result<SidecarJobObject, String>,
    ) -> Result<(), String> {
        use std::os::windows::io::{AsRawHandle, RawHandle};

        #[link(name = "ntdll")]
        extern "system" {
            fn NtResumeProcess(process: RawHandle) -> i32;
        }

        // The child is suspended from spawn. If binding fails, Drop kills it
        // before it can run or create a descendant outside the Job.
        self.job = Some(attach(self.child())?);
        let status = unsafe { NtResumeProcess(self.child().as_raw_handle()) };
        if status != 0 {
            return Err(format!(
                "Cannot resume Pi^n backend (NTSTATUS 0x{:08x})",
                status as u32
            ));
        }
        Ok(())
    }

    fn child(&mut self) -> &mut Child {
        self.child
            .as_mut()
            .expect("owned child is only taken in Drop")
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        drop(child.stdin.take());
        // Close the job even if the backend has already exited: descendants
        // can still be running, holding pipe handles or bundled binaries open.
        #[cfg(windows)]
        drop(self.job.take());
        force_terminate_child(child);
    }
}

pub struct BackendSidecar {
    info: ReadyInfo,
    running: Mutex<Option<(OwnedChild, StderrDrain)>>,
    shutdown_timeout: Duration,
}

impl BackendSidecar {
    pub fn start(config: SidecarConfig) -> Result<Self, BackendError> {
        Self::start_cancellable(config, &AtomicBool::new(false))
    }

    pub(crate) fn start_cancellable(
        config: SidecarConfig,
        stopping: &AtomicBool,
    ) -> Result<Self, BackendError> {
        let mut command = build_sidecar_command(&config)?;
        if stopping.load(Ordering::Acquire) {
            return Err(BackendError::shutdown());
        }
        let child = command.spawn().map_err(|error| {
            format!(
                "Cannot launch Pi^n backend `{}`: {error}",
                config.backend_executable.display()
            )
        })?;
        Self::start_child_cancellable(
            child,
            config.startup_timeout,
            config.shutdown_timeout,
            stopping,
        )
    }

    #[cfg(test)]
    pub(crate) fn start_child(
        child: Child,
        startup: Duration,
        shutdown: Duration,
    ) -> Result<Self, BackendError> {
        Self::start_child_cancellable(child, startup, shutdown, &AtomicBool::new(false))
    }

    fn start_child_cancellable(
        child: Child,
        startup_timeout: Duration,
        shutdown_timeout: Duration,
        stopping: &AtomicBool,
    ) -> Result<Self, BackendError> {
        let mut process = OwnedChild::new(child);
        #[cfg(windows)]
        process.attach_and_resume(SidecarJobObject::assign_child)?;
        let child = process.child();
        if child.stdin.is_none() {
            return Err("Failed to attach stdin pipe to Pi^n backend".into());
        }
        let stdout = child
            .stdout
            .take()
            .ok_or("Failed to attach stdout pipe to Pi^n backend")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Failed to attach stderr pipe to Pi^n backend")?;
        let stderr = spawn_stderr_drain(stderr)
            .map_err(|error| format!("Cannot start Pi^n backend stderr reader: {error}"))?;
        let ready = spawn_stdout_reader(stdout)
            .map_err(|error| format!("Cannot start Pi^n backend stdout reader: {error}"))
            .map_err(BackendError::from)
            .and_then(|rx| wait_for_readiness(child, &rx, startup_timeout, stopping));
        match ready {
            Ok(info) => Ok(Self {
                info,
                running: Mutex::new(Some((process, stderr))),
                shutdown_timeout,
            }),
            Err(mut error) => {
                drop(process);
                error.message = stderr.with_tail(&error.message);
                Err(error)
            }
        }
    }

    pub fn info(&self) -> &ReadyInfo {
        &self.info
    }

    /// Return the backend loopback base URL if the owned backend is still alive.
    pub fn backend_url(&self) -> Result<String, BackendError> {
        let mut guard = self
            .running
            .lock()
            .map_err(|_| "Pi^n backend supervisor state was poisoned".to_string())?;
        let Some((process, _)) = guard.as_mut() else {
            return Err(BackendError::shutdown());
        };
        match process.child().try_wait() {
            Ok(None) => Ok(self.info.base_url.clone()),
            Ok(Some(status)) => {
                let (process, stderr) = guard.take().unwrap();
                drop(process);
                drop(guard);
                Err(BackendError::closed(stderr.with_tail(&format!(
                    "Pi^n backend exited unexpectedly after startup ({status})."
                ))))
            }
            Err(error) => Err(format!("Cannot inspect Pi^n backend process state: {error}").into()),
        }
    }

    // A failed process query is not proof of death. A replacement can
    // start only after try_wait reaped the child and dropped its job.
    pub(crate) fn stopped(&self) -> bool {
        self.running.lock().is_ok_and(|running| running.is_none())
    }

    /// Close stdin to trigger graceful backend shutdown, wait up to
    /// `shutdown_timeout`, and force-terminate only as a bounded fallback.
    pub fn shutdown(&self) -> ShutdownKind {
        let mut guard = self
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some((mut process, _)) = guard.take() else {
            return ShutdownKind::AlreadyStopped;
        };

        // Close stdin pipe (EOF) to signal graceful shutdown to `--desktop-sidecar`.
        let child = process.child();
        drop(child.stdin.take());
        let graceful = wait_briefly_for_exit(child, self.shutdown_timeout).is_some();
        // Keep ownership under the lock until the process has been cleaned up;
        // a concurrent updater must not see AlreadyStopped and start early.
        drop(process);
        if graceful {
            ShutdownKind::Graceful
        } else {
            ShutdownKind::Forced
        }
    }
}

impl Drop for BackendSidecar {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

pub fn build_sidecar_command(config: &SidecarConfig) -> Result<Command, String> {
    let mut command = Command::new(&config.backend_executable);
    command
        .args(["--desktop-sidecar", env!("CARGO_PKG_VERSION"), EXPECTED_API_MEDIA_TYPE.trim()])
        .args(&config.extra_args)
        .env("PI_N_PORT", "0")
        .env("PI_N_DATA_DIR", &config.data_dir)
        // Supply both the backend contract env var (`PI_N_INSTALLATION_ROOT`)
        // and `PI_N_INSTALLATION_DIR` so bundled resources resolve uniformly.
        .env("PI_N_INSTALLATION_ROOT", &config.installation_root)
        .env("PI_N_INSTALLATION_DIR", &config.installation_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut fallback_dirs = Vec::new();
    if let Some(node) = &config.bundled_node {
        command
            .env("PI_N_TRUSTED_NODE", node)
            .env("PI_N_NODE_PATH", node);
        if let Some(parent) = node.parent() {
            fallback_dirs.push(parent.to_path_buf());
        }
    }
    if let Some(git) = &config.trusted_git {
        command.env("PI_N_TRUSTED_GIT", git);
        if let Some(parent) = git.parent() {
            fallback_dirs.push(parent.to_path_buf());
        }
    } else if config.managed_git_path.is_some() {
        // Desktop discovery already rejected the inherited override. Leaving
        // it set prevents the backend from probing the managed Git once ready.
        command.env_remove("PI_N_TRUSTED_GIT");
    }
    if let Some(managed_git) = &config.managed_git_path {
        command.env("PI_N_MANAGED_GIT_PATH", managed_git);
    }
    if !fallback_dirs.is_empty() || config.base_path.is_some() {
        let key = path_env_key();
        let existing = std::env::var_os(&key);
        let base = config.base_path.as_deref().or(existing.as_deref());
        let merged = build_fallback_path(base, &fallback_dirs)?;
        command.env(key, merged);
    }

    for (key, value) in &config.extra_env {
        command.env(key, value);
    }

    configure_child_isolation(&mut command);
    Ok(command)
}

pub(crate) fn configure_child_isolation(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Put the backend in its own process group so bounded force-termination
        // can reap the entire group without signaling the desktop shell.
        unsafe {
            command.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
}

/// Capture small probe output with the same process ownership as the backend.
/// Use one deadline for process exit and pipe draining.
pub(crate) fn read_probe_stdout(command: &mut Command, deadline: Instant) -> Result<Vec<u8>, String> {
    use std::io::Read;

    const MAX_OUTPUT_BYTES: u64 = 64 * 1024;
    const TIMED_OUT: &str = "Timed out waiting for probe output or exit";
    if Instant::now() >= deadline {
        return Err(TIMED_OUT.into());
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_child_isolation(command);
    let mut process = OwnedChild::new(command.spawn().map_err(|error| error.to_string())?);
    #[cfg(windows)]
    process.attach_and_resume(SidecarJobObject::assign_child)?;
    let result = (|| -> Result<_, String> {
        let stdout = process.child().stdout.take().ok_or("Missing probe stdout")?;
        let (sender, reader) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("pi-n-probe-stdout".into())
            .spawn(move || {
                let mut bytes = Vec::new();
                let result = stdout.take(MAX_OUTPUT_BYTES + 1).read_to_end(&mut bytes);
                let _ = sender.send(result.map(|_| bytes));
            })
            .map_err(|error| error.to_string())?;

        let bytes = reader
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => TIMED_OUT.to_string(),
                mpsc::RecvTimeoutError::Disconnected => "Probe output reader stopped".into(),
            })?
            .map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_OUTPUT_BYTES {
            return Err("Probe output exceeded 64 KiB".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let status = wait_briefly_for_exit(process.child(), remaining).ok_or(TIMED_OUT)?;
        Ok((bytes, status))
    })();
    #[cfg(unix)]
    if result.is_err() {
        // Signal before reaping the leader. It may already have exited while
        // a descendant still owns stdout, and its PID still pins the group.
        terminate_child_group(process.child());
    }
    let (bytes, status) = result?;
    if !status.success() {
        return Err(format!("Probe exited unsuccessfully ({status})"));
    }
    Ok(bytes)
}

const MAX_READY_LINE_BYTES: usize = 64 * 1024;

struct StderrDrain {
    buffer: Arc<Mutex<StderrBuffer>>,
    finished: mpsc::Receiver<()>,
}

impl StderrDrain {
    fn with_tail(&self, message: &str) -> String {
        // Process exit doesn't imply the reader has consumed the last writes.
        // A descendant may also keep the pipe open, so never join the reader.
        let _ = self.finished.recv_timeout(STDERR_DRAIN_TIMEOUT);
        let tail = self
            .buffer
            .lock()
            .map(|guard| guard.snapshot())
            .unwrap_or_default();
        format_with_stderr(message, &tail)
    }
}

fn spawn_stderr_drain(stderr: impl io::Read + Send + 'static) -> io::Result<StderrDrain> {
    let buffer = Arc::new(Mutex::new(StderrBuffer::new()));
    let sink = Arc::clone(&buffer);
    let (done, finished) = mpsc::channel();
    thread::Builder::new()
        .name("pi-n-sidecar-stderr".into())
        .spawn(move || {
            drain_stderr(BufReader::new(stderr), |line| {
                let text = String::from_utf8_lossy(line.strip_suffix(b"\r").unwrap_or(line));
                if let Ok(mut guard) = sink.lock() {
                    guard.push(text.to_string());
                }
                let _ = writeln!(io::stderr(), "[Pi^n-backend] {text}");
            });
            let _ = done.send(());
        })?;
    Ok(StderrDrain { buffer, finished })
}

fn drain_stderr(mut reader: impl BufRead, mut emit: impl FnMut(&[u8])) {
    let mut line = Vec::with_capacity(512);
    loop {
        let available = match reader.fill_buf() {
            Ok(buf) if !buf.is_empty() => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            _ => {
                if !line.is_empty() {
                    emit(&line);
                }
                break;
            }
        };
        let newline = available.iter().position(|&b| b == b'\n');
        let count = newline.unwrap_or(available.len());
        // Retain the newest bytes of a long line regardless of pipe read boundaries.
        let chunk = &available[count.saturating_sub(MAX_STDERR_LINE_BYTES)..count];
        let excess = (line.len() + chunk.len()).saturating_sub(MAX_STDERR_LINE_BYTES);
        line.drain(..excess);
        line.extend_from_slice(chunk);
        reader.consume(count + usize::from(newline.is_some()));
        if newline.is_some() {
            emit(&line);
            line.clear();
        }
    }
}

fn spawn_stdout_reader(
    stdout: impl io::Read + Send + 'static,
) -> io::Result<mpsc::Receiver<StdoutEvent>> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("pi-n-sidecar-stdout".into())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut raw = Vec::with_capacity(256);
            let mut announced = false;
            while !announced {
                raw.clear();
                let mut overflowed = false;
                loop {
                    let available = match reader.fill_buf() {
                        Ok([]) => break,
                        Ok(buf) => buf,
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(error) => {
                            let _ = tx.send(StdoutEvent::ReadFailed(error));
                            return;
                        }
                    };
                    if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                        let take = pos + 1;
                        let cap = MAX_READY_LINE_BYTES.saturating_sub(raw.len());
                        raw.extend_from_slice(&available[..take.min(cap)]);
                        if take > cap {
                            overflowed = true;
                        }
                        reader.consume(take);
                        break;
                    }
                    let count = available.len();
                    let cap = MAX_READY_LINE_BYTES.saturating_sub(raw.len());
                    raw.extend_from_slice(&available[..count.min(cap)]);
                    if count > cap {
                        overflowed = true;
                    }
                    reader.consume(count);
                }
                if raw.is_empty() && !overflowed {
                    let _ = tx.send(StdoutEvent::Closed);
                    return;
                }
                if overflowed {
                    let _ = tx.send(StdoutEvent::InvalidLine(
                        "Backend readiness line exceeded 64 KiB".into(),
                    ));
                    break;
                }
                let text = String::from_utf8_lossy(&raw);
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                announced = true;
                match parse_ready_line(trimmed) {
                    Ok(info) => {
                        let _ = tx.send(StdoutEvent::Ready(info));
                    }
                    Err(reason) => {
                        let _ = tx.send(StdoutEvent::InvalidLine(format!(
                            "{reason} (line: {trimmed:?})"
                        )));
                    }
                }
            }
            // Drain any subsequent stdout without heap allocations so the pipe never blocks.
            let _ = io::copy(&mut reader, &mut io::sink());
        })?;
    Ok(rx)
}

pub fn parse_ready_line(line: &str) -> Result<ReadyInfo, String> {
    let parsed: ReadyMessage = serde_json::from_str(line)
        .map_err(|error| format!("Invalid backend readiness JSON: {error}"))?;
    if parsed.kind != "pi_n_ready" {
        return Err(format!(
            "Unexpected backend readiness event type: {:?}",
            parsed.kind
        ));
    }
    if parsed.port == 0 {
        return Err("Backend reported invalid readiness port 0".into());
    }
    Ok(ReadyInfo {
        port: parsed.port,
        base_url: format!("http://127.0.0.1:{}", parsed.port),
        data_dir: parsed.data_dir,
    })
}

fn wait_for_readiness(
    child: &mut Child,
    rx: &mpsc::Receiver<StdoutEvent>,
    timeout: Duration,
    stopping: &AtomicBool,
) -> Result<ReadyInfo, BackendError> {
    let deadline = Instant::now() + timeout;
    loop {
        if stopping.load(Ordering::Acquire) {
            return Err(BackendError::shutdown());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(BackendError {
                kind: BackendErrorKind::ReadinessTimeout,
                message: format!(
                    "Timed out after {}ms waiting for Pi^n backend readiness signal.",
                    timeout.as_millis()
                ),
            });
        }

        let step = remaining.min(Duration::from_millis(25));
        match rx.recv_timeout(step) {
            Ok(StdoutEvent::Ready(info)) => return Ok(info),
            Ok(StdoutEvent::InvalidLine(detail)) => {
                return Err(format!("Pi^n backend violated readiness protocol: {detail}").into());
            }
            Ok(StdoutEvent::ReadFailed(error)) => {
                return Err(format!("Cannot read Pi^n backend readiness signal: {error}").into());
            }
            event @ (Ok(StdoutEvent::Closed) | Err(mpsc::RecvTimeoutError::Disconnected)) => {
                // Pipe close can arrive before the process's exit status is available.
                if let Some(status) = wait_briefly_for_exit(child, Duration::from_millis(300)) {
                    return Err(early_exit_message(status));
                }
                // Losing our reader is not the same as EOF from the child.
                return Err(if matches!(event, Ok(StdoutEvent::Closed)) {
                    BackendError::closed("Pi^n backend closed stdout before emitting a readiness signal.")
                } else {
                    "Pi^n backend readiness channel closed unexpectedly.".into()
                });
            }
            Err(mpsc::RecvTimeoutError::Timeout) => match child.try_wait() {
                Ok(Some(status)) => return Err(early_exit_message(status)),
                Ok(None) => {}
                Err(error) => {
                    return Err(
                        format!("Cannot inspect Pi^n backend process state: {error}").into(),
                    );
                }
            },
        }
    }
}

fn early_exit_message(status: ExitStatus) -> BackendError {
    BackendError::closed(format!(
        "Pi^n backend exited before becoming ready ({status})."
    ))
}

fn wait_briefly_for_exit(child: &mut Child, max_wait: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + max_wait;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Err(_) => return None,
            Ok(None) => {}
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        thread::sleep(remaining.min(Duration::from_millis(15)));
    }
}

fn format_with_stderr(message: &str, stderr_tail: &str) -> String {
    let trimmed = stderr_tail.trim();
    if trimmed.is_empty() {
        message.to_string()
    } else {
        format!("{message}\nBackend stderr:\n{trimmed}")
    }
}

#[cfg(unix)]
fn terminate_child_group(child: &Child) {
    if let Ok(pid) = libc::pid_t::try_from(child.id()) {
        if pid > 0 {
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
}

fn force_terminate_child(mut child: Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    terminate_child_group(&child);
    // This also handles failed Windows Job assignment while the child is
    // still suspended.
    let _ = child.kill();
    let exited = wait_briefly_for_exit(&mut child, FORCE_EXIT_TIMEOUT);
    #[cfg(unix)]
    if exited.is_none() {
        // A process stuck in the kernel may exit later. Reap it without
        // keeping the desktop thread blocked on wait().
        let _ = thread::Builder::new()
            .name("pi-n-sidecar-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(not(unix))]
    let _ = exited;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::fs;

    #[cfg(unix)]
    fn write_script(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn managed_git_bootstrap_clears_only_an_unverified_git_override() {
        let mut config = SidecarConfig::new(
            "backend".into(),
            "runtime".into(),
            None,
            None,
            "data".into(),
        );
        let git_binding = |config: &SidecarConfig| {
            let command = build_sidecar_command(config).unwrap();
            command.get_envs().find_map(|(key, value)| {
                (key == "PI_N_TRUSTED_GIT").then(|| value.map(OsString::from))
            })
        };
        assert_eq!(git_binding(&config), None);
        config.managed_git_path = Some("tools/git".into());
        assert_eq!(git_binding(&config), Some(None));
        config.trusted_git = Some("verified/git".into());
        assert_eq!(git_binding(&config), Some(Some("verified/git".into())));
    }

    #[test]
    fn readiness_reader_failure_is_not_a_closed_process() {
        struct FailedRead;
        impl io::Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("stderr: exited unexpectedly"))
            }
        }
        let rx = spawn_stdout_reader(FailedRead).unwrap();
        let node = std::env::var_os("npm_node_execpath").unwrap_or_else(|| "node".into());
        let mut child = Command::new(node)
            .env_remove("NODE_OPTIONS")
            .args(["-e", "process.stdin.resume()"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let result = wait_for_readiness(
            &mut child,
            &rx,
            Duration::from_secs(5),
            &AtomicBool::new(false),
        );
        let _ = child.kill();
        let _ = child.wait();
        let error = result.unwrap_err();
        assert_eq!(error.kind, BackendErrorKind::NotReady);
        assert!(error.message.contains("exited unexpectedly"));
    }

    #[test]
    fn ipc_failure_kind_is_independent_of_diagnostics() {
        let message = "stderr: exited unexpectedly";
        for (error, kind) in [
            (BackendError::from(message), "not_ready"),
            (BackendError::closed(message), "closed"),
            (
                BackendError {
                    kind: BackendErrorKind::ReadinessTimeout,
                    message: message.into(),
                },
                "readiness_timeout",
            ),
        ] {
            assert_eq!(
                serde_json::to_value(error).unwrap(),
                serde_json::json!({ "kind": kind, "message": message })
            );
        }
    }

    #[test]
    fn parse_ready_line_accepts_valid_payload_and_rejects_invalid_ones() {
        let info =
            parse_ready_line(r#"{"type":"pi_n_ready","port":54321,"dataDir":"/tmp/pi-n/data"}"#)
                .unwrap();
        assert_eq!(info.port, 54321);
        assert_eq!(info.base_url, "http://127.0.0.1:54321");
        assert_eq!(info.data_dir, "/tmp/pi-n/data");

        assert!(parse_ready_line(r#"{"type":"pi_n_ready","port":0,"dataDir":"/x"}"#).is_err());
        assert!(parse_ready_line(r#"{"type":"other","port":1234,"dataDir":"/x"}"#).is_err());
        assert!(parse_ready_line("not json").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_reads_readiness_passes_desktop_env_and_exits_gracefully_on_stdin_close() {
        let temp = tempfile::tempdir().unwrap();
        let env_dump = temp.path().join("env.txt");
        let fake_node = temp.path().join("node/bin/node");
        fs::create_dir_all(fake_node.parent().unwrap()).unwrap();
        fs::write(&fake_node, "#!/bin/sh\nexit 0\n").unwrap();
        let resources = temp.path().join("resources/runtime");
        fs::create_dir_all(&resources).unwrap();
        let data = temp.path().join("app-data/data");
        fs::create_dir_all(&data).unwrap();

        let script = write_script(
            temp.path(),
            "fake-backend.sh",
            &format!(
                r#"printf 'ARGS=%s\nPORT=%s\nDATA=%s\nROOT=%s\nDIR=%s\nNODE=%s\nPATH=%s\n' "$*" "$PI_N_PORT" "$PI_N_DATA_DIR" "$PI_N_INSTALLATION_ROOT" "$PI_N_INSTALLATION_DIR" "$PI_N_TRUSTED_NODE" "$PATH" > "{}"
printf '{{"type":"pi_n_ready","port":43210,"dataDir":"%s"}}\n' "$PI_N_DATA_DIR"
# Block until parent closes stdin, then exit cleanly (pure POSIX builtin; no external `cat`).
while IFS= read -r _; do :; done
exit 0"#,
                env_dump.display()
            ),
        );

        let mut config = SidecarConfig::new(
            script,
            resources.clone(),
            Some(fake_node.clone()),
            None,
            data.clone(),
        );
        let user_bin = temp.path().join("user/bin");
        config.base_path =
            Some(std::env::join_paths([&user_bin, &PathBuf::from("/usr/bin")]).unwrap());
        let sidecar = BackendSidecar::start(config).unwrap();
        assert_eq!(sidecar.backend_url().unwrap(), "http://127.0.0.1:43210");

        let dumped = fs::read_to_string(&env_dump).unwrap();
        let args = format!("ARGS=--desktop-sidecar {} {}\n", env!("CARGO_PKG_VERSION"), EXPECTED_API_MEDIA_TYPE.trim());
        assert!(dumped.contains(&args), "{dumped}");
        assert!(dumped.contains("PORT=0\n"), "{dumped}");
        assert!(
            dumped.contains(&format!("DATA={}\n", data.display())),
            "{dumped}"
        );
        assert!(
            dumped.contains(&format!("ROOT={}\n", resources.display())),
            "{dumped}"
        );
        assert!(
            dumped.contains(&format!("DIR={}\n", resources.display())),
            "{dumped}"
        );
        assert!(
            dumped.contains(&format!("NODE={}\n", fake_node.display())),
            "{dumped}"
        );
        assert!(
            dumped.contains(&format!(
                "PATH={}:/usr/bin:{}\n",
                user_bin.display(),
                fake_node.parent().unwrap().display()
            )),
            "{dumped}"
        );

        assert_eq!(sidecar.shutdown(), ShutdownKind::Graceful);
        assert_eq!(sidecar.shutdown(), ShutdownKind::AlreadyStopped);
        assert_eq!(
            sidecar.backend_url().unwrap_err().kind,
            BackendErrorKind::Closed
        );
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_reports_early_exit_with_stderr_diagnostics() {
        let temp = tempfile::tempdir().unwrap();
        let script = write_script(
            temp.path(),
            "crash-backend.sh",
            "echo 'fatal startup failure: lock busy' >&2\nexit 23",
        );

        let mut config = SidecarConfig::new(
            script,
            temp.path().to_path_buf(),
            None,
            None,
            temp.path().join("data"),
        );
        config.startup_timeout = Duration::from_secs(3);

        let err = BackendSidecar::start(config).err().unwrap();
        assert_eq!(err.kind, BackendErrorKind::Closed);
        assert!(
            err.message.contains("exited before becoming ready"),
            "{err}"
        );
        assert!(
            err.message.contains("fatal startup failure: lock busy"),
            "{err}"
        );
    }

    #[test]
    fn stderr_drain_survives_non_utf8_bytes_and_captures_following_lines() {
        let mut payload = b"first line\nlegacy byte: ".to_vec();
        payload.extend_from_slice(&[0xff, 0xfe]);
        payload.extend_from_slice(b"\r\nafter invalid utf8");
        let drain = spawn_stderr_drain(io::Cursor::new(payload)).unwrap();
        let diagnostic = drain.with_tail("startup failed");
        assert!(diagnostic.contains("first line\nlegacy byte: "));
        assert!(diagnostic.ends_with("after invalid utf8"), "{diagnostic}");
    }

    #[test]
    fn stderr_drain_keeps_end_of_overlong_line_across_reads() {
        let mut payload = vec![0xff; MAX_STDERR_LINE_BYTES + 17];
        payload.extend_from_slice(b"error detail\nfinal unterminated line");
        let mut buffer = StderrBuffer::new();
        drain_stderr(
            BufReader::with_capacity(3000, io::Cursor::new(payload)),
            |line| buffer.push(String::from_utf8_lossy(line).into_owned()),
        );
        let tail = buffer.snapshot();
        assert!(tail.ends_with("error detail\nfinal unterminated line"));
        assert!(tail.len() <= STDERR_RING_MAX_BYTES + 1);
    }

    #[cfg(windows)]
    fn windows_fixture_command(script: &str) -> Command {
        // Parallel PowerShell cold starts can exhaust the probe and readiness
        // deadlines on CI. Use the desktop test runner's Node directly instead.
        let node = std::env::var_os("npm_node_execpath").unwrap_or_else(|| "node.exe".into());
        let mut command = Command::new(node);
        command.env_remove("NODE_OPTIONS").args(["-e", script]);
        command
    }

    #[cfg(windows)]
    const WINDOWS_FIXTURE_HANG: &str = "setTimeout(() => {}, 30000)";

    #[cfg(windows)]
    fn windows_fixture(script: &str) -> Child {
        let mut command = windows_fixture_command(script);
        configure_child_isolation(&mut command);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn probe_stdout_reads_small_output_and_bounds_a_hung_process() {
        #[cfg(windows)]
        let (mut ready, mut hung) = (
            windows_fixture_command("process.stdout.write('git version fixture')"),
            windows_fixture_command(WINDOWS_FIXTURE_HANG),
        );
        #[cfg(unix)]
        let (mut ready, mut hung) = (
            {
                let mut command = Command::new("/bin/sh");
                command.args(["-c", "printf 'git version fixture'"]);
                command
            },
            {
                let mut command = Command::new("/bin/sh");
                command.args(["-c", "exec sleep 30"]);
                command
            },
        );
        let output = read_probe_stdout(&mut ready, Instant::now() + Duration::from_secs(5)).unwrap();
        assert_eq!(output, b"git version fixture");
        let started = Instant::now();
        let error = read_probe_stdout(&mut hung, started + Duration::from_millis(200)).unwrap_err();
        assert!(error.contains("Timed out"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn probe_stdout_timeout_kills_descendants_of_an_exited_probe() {
        let temp = tempfile::tempdir().unwrap();
        let mut command = Command::new("/bin/sh");
        command.current_dir(temp.path()).args([
            "-c",
            "(sleep 1; : > kept-running) & : > child-started; exit 0",
        ]);
        let error = read_probe_stdout(&mut command, Instant::now() + Duration::from_millis(250))
            .unwrap_err();
        assert!(error.contains("Timed out"), "{error}");
        assert!(temp.path().join("child-started").is_file());
        thread::sleep(Duration::from_secs(1));
        assert!(!temp.path().join("kept-running").exists());
    }

    #[cfg(windows)]
    const WINDOWS_FIXTURE_READY: &str =
        r#"console.log('{"type":"pi_n_ready","port":43211,"dataDir":"fixture"}');"#;

    #[cfg(windows)]
    #[test]
    fn sidecar_reports_windows_exit_status_and_final_stderr_on_startup_failure() {
        let child = windows_fixture(
            "process.stderr.write('fixture trailing diagnostic'); process.exitCode = 23",
        );
        let err =
            BackendSidecar::start_child(child, Duration::from_secs(10), DEFAULT_SHUTDOWN_TIMEOUT)
                .err()
                .unwrap();
        assert_eq!(err.kind, BackendErrorKind::Closed);
        assert!(
            err.message.contains("exited before becoming ready"),
            "{err}"
        );
        assert!(err.message.contains("23"), "{err}");
        assert!(
            err.message.ends_with("fixture trailing diagnostic"),
            "{err}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn failed_windows_job_assignment_leaves_no_running_backend() {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject,
        };

        let mut child = windows_fixture(&format!("console.log('started'); {WINDOWS_FIXTURE_HANG}"));
        let mut stdout = child.stdout.take().unwrap();
        let mut process = OwnedChild::new(child);
        let observer = process.child().as_handle().try_clone_to_owned().unwrap();
        assert_eq!(
            process
                .attach_and_resume(|_| Err("fixture assignment failure".into()))
                .unwrap_err(),
            "fixture assignment failure"
        );
        drop(process);
        assert_eq!(
            unsafe { WaitForSingleObject(observer.as_raw_handle(), 0) },
            WAIT_OBJECT_0
        );
        let mut output = String::new();
        io::Read::read_to_string(&mut stdout, &mut output).unwrap();
        assert!(output.is_empty(), "unbound backend ran: {output}");
    }

    #[cfg(windows)]
    #[test]
    fn sidecar_stops_windows_child_on_stdin_eof_or_forces_exit() {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject,
        };

        for (script, expected) in [
            ("process.stdin.resume()", ShutdownKind::Graceful),
            (WINDOWS_FIXTURE_HANG, ShutdownKind::Forced),
        ] {
            let child = windows_fixture(&format!("{WINDOWS_FIXTURE_READY} {script}"));
            let handle = child.as_handle().try_clone_to_owned().unwrap();
            let timeout = if expected == ShutdownKind::Graceful {
                DEFAULT_SHUTDOWN_TIMEOUT
            } else {
                Duration::from_millis(100)
            };
            let sidecar =
                BackendSidecar::start_child(child, Duration::from_secs(10), timeout).unwrap();
            assert_eq!(sidecar.info().port, 43211);
            {
                let running = sidecar.running.lock().unwrap();
                let (process, _) = running.as_ref().unwrap();
                assert!(
                    process.job.is_some(),
                    "fixture must be assigned to a Job Object"
                );
            }
            let started = Instant::now();
            assert_eq!(sidecar.shutdown(), expected);
            assert!(started.elapsed() < timeout + FORCE_EXIT_TIMEOUT + Duration::from_secs(1));
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
                WAIT_OBJECT_0
            );
            assert_eq!(sidecar.shutdown(), ShutdownKind::AlreadyStopped);
        }
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_times_out_with_diagnostics_and_terminates_hung_startup() {
        let temp = tempfile::tempdir().unwrap();
        let script = write_script(
            temp.path(),
            "hang-backend.sh",
            "echo 'still initializing...' >&2\nsleep 30",
        );

        let mut config = SidecarConfig::new(
            script,
            temp.path().to_path_buf(),
            None,
            None,
            temp.path().join("data"),
        );
        config.startup_timeout = Duration::from_millis(1500);

        let err = BackendSidecar::start(config).err().unwrap();
        assert_eq!(err.kind, BackendErrorKind::ReadinessTimeout);
        assert!(err.message.contains("Timed out"), "{err}");
        assert!(err.message.contains("still initializing..."), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_force_terminates_when_child_ignores_stdin_eof() {
        let temp = tempfile::tempdir().unwrap();
        let script = write_script(
            temp.path(),
            "stubborn-backend.sh",
            r#"printf '{"type":"pi_n_ready","port":43211,"dataDir":"/tmp/d"}\n'
# Ignore stdin EOF and keep sleeping so bounded force-kill fallback triggers.
sleep 30"#,
        );

        let mut config = SidecarConfig::new(
            script,
            temp.path().to_path_buf(),
            None,
            None,
            temp.path().join("data"),
        );
        config.shutdown_timeout = Duration::from_millis(200);

        let sidecar = BackendSidecar::start(config).unwrap();
        let started = Instant::now();
        assert_eq!(sidecar.shutdown(), ShutdownKind::Forced);
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
