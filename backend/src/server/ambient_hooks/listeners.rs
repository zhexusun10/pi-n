//! The sidecar owns a group of supervised process trees per Hook.
use super::*;
use crate::process_control::{self, ProcessTree};
use std::{
    collections::HashMap,
    process::{Child, Command, Stdio},
    sync::{mpsc, MutexGuard},
    time::Duration,
};

struct Listener {
    stop: mpsc::Sender<()>,
    sink: Option<Arc<stream::Sink>>,
    observation: Arc<Observation>,
    finished: mpsc::Receiver<()>,
    thread: thread::JoinHandle<()>,
}

// Lives exactly as long as this listener group. Counters describe transport
// only: a well-formed, filtered event is not evidence of business delivery.
#[derive(Default)]
struct State {
    restarts: u64,
    restarting: bool,
    invalid_lines: u64,
    rejected_events: u64,
    issue: Option<&'static str>,
}

#[derive(Default)]
pub(super) struct Observation(Mutex<State>);

impl Observation {
    fn update(&self, id: &str, change: impl FnOnce(&mut State)) {
        let Ok(mut state) = self.0.lock() else { return };
        let before = (state.restarting, state.issue);
        change(&mut state);
        let changed = before != (state.restarting, state.issue);
        drop(state);
        if changed {
            sse::notify_hook_activity(id);
        }
    }

    pub fn input(&self, id: &str, issue: Option<&'static str>) {
        self.update(id, |s| {
            match issue {
                Some("invalid-line") => s.invalid_lines += 1,
                Some("rejected" | "id-conflict" | "reserved") => s.rejected_events += 1,
                _ => {}
            }
            // Keep the specific failure if stdout closes immediately afterwards.
            if issue != Some("stdout-closed") || s.issue.is_none() {
                s.issue = issue;
            }
        });
    }
}

pub(super) fn observations(directory: &Path) -> Vec<Value> {
    let Ok(registry) = registry().lock() else {
        return Vec::new();
    };
    let Some(group) = registry.listeners.get(directory) else {
        return Vec::new();
    };
    group.iter().take(12).enumerate().filter_map(|(index, listener)| {
        let state = listener.observation.0.lock().ok()?;
        let mut report = json!({"index":index,"restarts":state.restarts,
            "state":if state.restarting {"restarting"} else {"running"}});
        if listener.sink.is_some() {
            report["invalidLines"] = json!(state.invalid_lines);
            report["rejectedEvents"] = json!(state.rejected_events);
        }
        if let Some(issue) = state.issue {
            report["issue"] = json!(issue);
            report["hint"] = json!(match issue {
                "invalid-line" => "Write one UTF-8 JSON object per line, at most 64 KiB. Flush each line and send diagnostics to stderr.",
                "reserved" => "External event id and type cannot start with pi:.",
                "id-conflict" => "Use a new id when the event changes. Reuse an id only for identical retries.",
                "rejected" => "Check that id and type are nonempty strings and payload is an object.",
                "restart-failed" => "Check that the listener program is still available to Pi-n.",
                _ => "Keep stdout open while watching for events.",
            });
        } else if state.restarting {
            report["hint"] = json!("The listener exited. Pi-n will retry. Check that it stays running while waiting for events.");
        }
        Some(report)
    }).collect()
}

impl Listener {
    fn request_stop(&self) {
        if let Some(sink) = &self.sink {
            sink.stopped.store(true, Ordering::Release);
        }
        let _ = self.stop.send(());
    }

    fn stop(self) {
        self.request_stop();
        // A detached external process can keep the stdout pipe open after the
        // listener tree is terminated. Never block shutdown on a reader that
        // cannot observe the stop flag while blocked in read_until().
        if self.finished.recv_timeout(Duration::from_secs(2)).is_ok() {
            let _ = self.thread.join();
        }
    }
}

static EDITS: Mutex<()> = Mutex::new(());
pub(super) fn edit_guard() -> Result<MutexGuard<'static, ()>, String> {
    EDITS.lock().map_err(|e| e.to_string())
}

#[derive(Default)]
struct Registry {
    listeners: HashMap<PathBuf, Vec<Listener>>,
    closing: BTreeSet<PathBuf>,
}
fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

pub(super) fn script_path(directory: &Path, script: &str) -> Result<PathBuf, String> {
    let path = directory.join(script);
    if !path.is_file() {
        return Err(format!("Listener script is not a file: {script}"));
    }
    Ok(path)
}

fn spawn(command: &mut Command) -> Result<(Child, ProcessTree), String> {
    process_control::configure_command(command);
    process_control::spawn_tracked(command, None)
}

fn supervise(
    mut child: Child,
    mut tree: ProcessTree,
    mut command: Command,
    stop: mpsc::Receiver<()>,
    name: PathBuf,
    sink: Option<Arc<stream::Sink>>,
    observation: Arc<Observation>,
    restart_delay: Duration,
) {
    let id = name
        .file_name()
        .and_then(|id| id.to_str())
        .unwrap_or_default();
    loop {
        // A fresh child has a fresh pipe. Read concurrently so neither a full
        // pipe nor a program waiting indefinitely for input blocks supervision.
        let reader = child.stdout.take().zip(sink.clone()).map(|(pipe, sink)| {
            let observation = observation.clone();
            let (done, finished) = mpsc::channel();
            let handle = thread::spawn(move || {
                sink.read(pipe, &observation);
                let _ = done.send(());
            });
            (handle, finished)
        });
        let stopping = loop {
            if !matches!(
                stop.recv_timeout(Duration::from_millis(150)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                break true;
            }
            match child.try_wait() {
                Ok(None) => continue,
                Ok(Some(status)) => eprintln!("Hook listener {} exited ({status})", name.display()),
                Err(error) => eprintln!("Cannot observe Hook listener {}: {error}", name.display()),
            }
            tree.mark_reaped_if_empty();
            break false;
        };
        tree.terminate();
        let _ = child.wait();
        if let Some((handle, finished)) = reader {
            // Drain complete lines on natural exit, but never wait forever for
            // an external process that still holds the old stdout write end.
            if finished.recv_timeout(Duration::from_secs(2)).is_ok() {
                let _ = handle.join();
            }
        }
        if stopping {
            return;
        }
        observation.update(id, |s| s.restarting = true);
        // Stop, pause or replacement must interrupt even a long configured wait.
        let mut delay = restart_delay;
        loop {
            if !matches!(
                stop.recv_timeout(delay),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                return;
            }
            match spawn(&mut command) {
                Ok(next) => {
                    (child, tree) = next;
                    observation.update(id, |s| {
                        s.restarting = false;
                        s.restarts += 1;
                        s.issue = None;
                    });
                    break;
                }
                Err(error) => {
                    observation.input(id, Some("restart-failed"));
                    eprintln!("Cannot restart Hook listener {}: {error}", name.display());
                }
            }
            // A failed spawn must never shorten a deliberately longer delay.
            delay = (delay * 2).min(Duration::from_secs(30).max(restart_delay));
        }
    }
}

// Interrupt long waits and fast restart loops immediately, without joining
// our own reader. If publication still owns the registry, the queued watcher
// refresh will stop the newly published group under the edit guard.
pub(super) fn request_stop(directory: &Path) {
    if let Ok(registry) = registry().try_lock() {
        if let Some(group) = registry.listeners.get(directory) {
            for listener in group {
                listener.request_stop();
            }
        }
    }
}

/// Called under the edit guard before publishing a different receiver snapshot.
pub(super) fn stop(directory: &Path) -> Result<(), String> {
    let previous = registry()
        .lock()
        .map_err(|e| e.to_string())?
        .listeners
        .remove(directory);
    if let Some(group) = previous {
        for listener in group {
            listener.stop();
        }
    }
    Ok(())
}

pub(super) fn start_group(
    root: &Path,
    directory: &Path,
    service: Weak<Service>,
    id: &str,
    active: &ActiveHook,
    encoded: &str,
    url: &str,
    token: &str,
) -> Result<(), String> {
    let mut registry = registry().lock().map_err(|e| e.to_string())?;
    if registry.closing.contains(root) {
        return Err("Sidecar is shutting down".into());
    }
    let mut commands = Vec::new();
    if let Source::Managed {
        program,
        script,
        args,
    } = &active.definition.source
    {
        let mut command = Command::new(program);
        command
            .arg(crate::native::host_path(&script_path(directory, script)?))
            .args(args);
        commands.push((command, None));
    }
    for listener in active
        .definition
        .compact
        .iter()
        .flat_map(|plan| &plan.listeners)
    {
        let command = match listener.program() {
            compact::Program::Script(path) => {
                trigger_script::command(&crate::native::host_path(&script_path(directory, path)?))?
            }
            compact::Program::Command { program, args } => {
                trigger_script::program(directory, program, args)?
            }
        };
        let sink = matches!(listener, compact::Listener::Pipe { .. }).then(|| {
            Arc::new(stream::Sink {
                service: service.clone(),
                root: root.to_owned(),
                directory: directory.to_owned(),
                id: id.to_owned(),
                active: active.clone(),
                snapshot: encoded.to_owned(),
                stopped: AtomicBool::new(false),
            })
        });
        commands.push((command, sink));
    }
    if commands.is_empty() {
        return Ok(());
    }
    let mut group = Vec::new();
    let restart_delay = Duration::from_millis(active.definition.restart_delay_ms());
    for (command, sink) in commands {
        match start(
            directory,
            &active.repository,
            url,
            token,
            command,
            sink,
            restart_delay,
        ) {
            Ok(listener) => group.push(listener),
            Err(error) => {
                for listener in group {
                    listener.stop();
                }
                return Err(error);
            }
        }
    }
    registry.listeners.insert(directory.to_owned(), group);
    Ok(())
}

fn start(
    directory: &Path,
    repo: &str,
    url: &str,
    token: &str,
    mut command: Command,
    sink: Option<Arc<stream::Sink>>,
    restart_delay: Duration,
) -> Result<Listener, String> {
    // A canonical draft directory can carry Windows' verbatim prefix. Keep
    // that identity in the registry, not in the interpreter's module argv.
    let host_directory = crate::native::host_path(directory);
    command
        .current_dir(&host_directory)
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .env("PI_N_HOOK_DIR", &host_directory)
        .env("PI_N_LOCAL_DATA", host_directory.join("localData"))
        .env_remove("PI_N_SOURCE_LOG")
        .env_remove("PI_N_SOURCE_LOG_BYTES")
        .env("PI_N_PROJECT", repo);
    if sink.is_some() {
        command
            .stdout(Stdio::piped())
            .env_remove("PI_N_HOOK_URL")
            .env_remove("PI_N_HOOK_TOKEN")
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONIOENCODING", "utf-8");
    } else {
        command
            .stdout(Stdio::null())
            .env("PI_N_HOOK_URL", url)
            .env("PI_N_HOOK_TOKEN", token);
    }
    let (child, tree) = spawn(&mut command)
        .map_err(|e| format!("hook.json saved, listener failed to start: {e}"))?;
    let cleanup = tree.clone();
    let (stop, rx) = mpsc::channel();
    let (done, finished) = mpsc::channel();
    let name = directory.to_owned();
    let output = sink.clone();
    let observation = Arc::new(Observation::default());
    let monitor = observation.clone();
    let thread = thread::Builder::new()
        .name("pi-n-hook-listener".into())
        .spawn(move || {
            supervise(
                child,
                tree,
                command,
                rx,
                name,
                output,
                monitor,
                restart_delay,
            );
            let _ = done.send(());
        })
        .inspect_err(|_| cleanup.terminate())
        .map_err(|e| e.to_string())?;
    Ok(Listener {
        stop,
        sink,
        observation,
        finished,
        thread,
    })
}

pub(in crate::server) fn shutdown(root: &Path) {
    let Ok(_edit) = edit_guard() else {
        return;
    };
    let Ok(mut registry) = registry().lock() else {
        return;
    };
    registry.closing.insert(root.to_owned());
    let keys: Vec<_> = registry
        .listeners
        .keys()
        .filter(|path| path.starts_with(root))
        .cloned()
        .collect();
    for key in keys {
        if let Some(group) = registry.listeners.remove(&key) {
            for listener in group {
                listener.stop();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_listener_restart_delay_applies_to_normal_exit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("test");
        fs::create_dir(&dir).unwrap();
        // Longer than the old two-second interval. Check only the lower bound
        // so scheduling jitter or slow process startup cannot fail the test.
        let delay = 2_700;
        let manifest = json!({"on":"job", "prompt":"go", "restartDelayMs":delay,
            "listen":{"program":"node","args":["-e","process.exit(0)"]}});
        let active = ActiveHook {
            repository: root.to_string_lossy().into_owned(),
            definition: compact::parse(&serde_json::to_vec(&manifest).unwrap(), None).unwrap(),
        };
        let started = std::time::Instant::now();
        {
            let _edit = edit_guard().unwrap();
            start_group(root, &dir, Weak::new(), "test", &active, "", "", "").unwrap();
        }
        let restarted = loop {
            if observations(&dir)
                .first()
                .is_some_and(|r| r["restarts"] == 1)
            {
                break true;
            }
            if started.elapsed() > Duration::from_secs(10) {
                break false;
            }
            thread::sleep(Duration::from_millis(25));
        };
        let elapsed = started.elapsed();
        {
            let _edit = edit_guard().unwrap();
            stop(&dir).unwrap();
        }
        assert!(
            restarted && elapsed >= Duration::from_millis(delay),
            "{elapsed:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn managed_relative_listener_launches_from_a_canonical_windows_hook_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        struct Stop(PathBuf);
        impl Drop for Stop {
            fn drop(&mut self) {
                shutdown(&self.0);
            }
        }
        let _stop = Stop(root.clone());
        let dir = root.join("Hook 乙");
        fs::create_dir_all(dir.join("scripts")).unwrap();
        fs::write(dir.join("scripts").join("watch.cjs"),
            "require('node:fs').writeFileSync('ready.json',JSON.stringify([process.cwd(),process.env.PI_N_HOOK_DIR]));setInterval(()=>{},1000);").unwrap();
        let repo = crate::native::host_path(&root);
        let ready = dir.join("ready.json");
        for script in ["scripts/watch.cjs", r"scripts\watch.cjs"] {
            let active: ActiveHook = serde_json::from_value(json!({"repository":repo,
                "definition":{"name":"test","wakeEvent":"x", "dynamicPrompt":"test",
                    "source":{"type":"managed","program":"node","script":script}}
            }))
            .unwrap();
            {
                let _edit = edit_guard().unwrap();
                start_group(
                    &root,
                    &dir,
                    Weak::new(),
                    "test",
                    &active,
                    &serde_json::to_string(&active).unwrap(),
                    "",
                    "",
                )
                .unwrap();
            }
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let record: Vec<String> = loop {
                if let Some(value) = fs::read(&ready)
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok())
                {
                    break value;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "listener never started for {script}"
                );
                thread::sleep(Duration::from_millis(30));
            };
            let host = crate::native::host_path(&dir)
                .to_string_lossy()
                .into_owned();
            assert_eq!(record, [host.clone(), host]);
            {
                let _edit = edit_guard().unwrap();
                stop(&dir).unwrap();
            }
            fs::remove_file(&ready).unwrap();
        }
    }
}
