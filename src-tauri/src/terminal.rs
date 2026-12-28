//! Each PTY owns an ordered binary channel. The WebView acknowledges batches
//! cumulatively. If it falls behind, only that PTY's reader waits.
pub use pi_n_host::terminal::*;
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex, RwLock, Weak},
    time::{Duration, Instant},
};
use tauri::ipc::{Channel, InvokeResponseBody};

const MAX_BATCH: usize = 64 * 1024;
const FLUSH: Duration = Duration::from_millis(3);
const WINDOW: u64 = 8;

#[derive(Default)]
struct Pending {
    data: Vec<u8>,
    deadline: Option<Instant>,
    exit: Option<TerminalExitEvent>,
    sent: u64,
    acknowledged: u64,
    closed: bool,
}

#[derive(Default)]
struct Stream {
    pending: Mutex<Pending>,
    wake: Condvar,
}

impl TerminalEventSink for Stream {
    fn emit_bytes(&self, _: &str, mut input: &[u8]) {
        let mut pending = self.pending.lock().unwrap();
        while !input.is_empty() {
            while !pending.closed && pending.data.len() == MAX_BATCH {
                pending = self.wake.wait(pending).unwrap();
            }
            if pending.closed {
                return;
            }
            if pending.data.is_empty() {
                pending.deadline = Some(Instant::now() + FLUSH);
            }
            let count = (MAX_BATCH - pending.data.len()).min(input.len());
            pending.data.extend_from_slice(&input[..count]);
            input = &input[count..];
            if pending.data.len() == count || pending.data.len() == MAX_BATCH {
                self.wake.notify_all();
            }
        }
    }

    fn emit_exit(&self, event: TerminalExitEvent) {
        self.pending.lock().unwrap().exit = Some(event);
        self.wake.notify_all();
    }
}

impl Stream {
    fn acknowledge(&self, through: u64) {
        let mut pending = self.pending.lock().unwrap();
        if through > pending.acknowledged && through <= pending.sent {
            pending.acknowledged = through;
            self.wake.notify_all();
        }
    }

    fn close(&self) {
        self.pending.lock().unwrap().closed = true;
        self.wake.notify_all();
    }

    fn pump(&self, output: Channel) -> tauri::Result<()> {
        loop {
            let mut pending = self.pending.lock().unwrap();
            loop {
                if pending.closed {
                    return Ok(());
                }
                if pending.data.is_empty() {
                    if let Some(exit) = pending.exit.take() {
                        drop(pending);
                        return output
                            .send(InvokeResponseBody::Json(serde_json::to_string(&exit)?));
                    }
                } else if pending.sent - pending.acknowledged < WINDOW {
                    let remaining = pending
                        .deadline
                        .unwrap()
                        .saturating_duration_since(Instant::now());
                    if pending.data.len() == MAX_BATCH
                        || pending.exit.is_some()
                        || remaining.is_zero()
                    {
                        break;
                    }
                    pending = self.wake.wait_timeout(pending, remaining).unwrap().0;
                    continue;
                }
                pending = self.wake.wait(pending).unwrap();
            }
            let data = std::mem::take(&mut pending.data);
            pending.sent += 1;
            self.wake.notify_all();
            drop(pending);
            output.send(InvokeResponseBody::Raw(data))?;
        }
    }
}

#[derive(Default)]
struct Registry {
    generation: u64,
    streams: HashMap<String, Weak<Stream>>,
}

// Retire old registrations synchronously at navigation. Killing their OS
// process trees may block, and must not kill a new page's terminals.
pub struct DesktopTerminals {
    manager: TerminalManager,
    registry: Mutex<Registry>,
    lifetime: RwLock<bool>,
}

impl DesktopTerminals {
    pub fn new() -> Self {
        Self {
            manager: TerminalManager::new(),
            registry: Mutex::default(),
            lifetime: RwLock::new(true),
        }
    }

    pub fn generation(&self) -> u64 {
        self.registry.lock().unwrap().generation
    }

    pub fn create(
        self: &Arc<Self>,
        generation: u64,
        path: &str,
        cols: Option<u16>,
        rows: Option<u16>,
        output: Channel,
    ) -> Result<TerminalSessionInfo, String> {
        let alive = self.lifetime.read().unwrap();
        if !*alive || self.generation() != generation {
            return Err("Terminal view closed".into());
        }
        let stream = Arc::new(Stream::default());
        let info = match self
            .manager
            .create_session(stream.clone(), path, cols, rows)
        {
            Ok(info) => info,
            Err(error) => {
                stream.close();
                return Err(error);
            }
        };
        let mut registry = self.registry.lock().unwrap();
        if registry.generation != generation {
            drop(registry);
            stream.close();
            self.manager.kill_session(&info.session_id);
            return Err("Terminal view closed".into());
        }
        registry.streams.retain(|_, s| s.strong_count() > 0);
        registry
            .streams
            .insert(info.session_id.clone(), Arc::downgrade(&stream));
        drop(registry);

        // Do not send startup bytes before checking page ownership. A broken
        // channel has no other reader: close the stream AND reap this exact
        // process tree instead of silently discarding all subsequent output.
        let id = info.session_id.clone();
        let owner = Arc::downgrade(self);
        if let Err(error) = std::thread::Builder::new()
            .name("pi-n-pty-output".into())
            .spawn(move || {
                if let Err(error) = stream.pump(output) {
                    stream.close();
                    if let Some(owner) = owner.upgrade() {
                        owner.kill_session(&id);
                    }
                    eprintln!("[Pi^n-desktop] Terminal channel closed: {error}");
                }
            })
        {
            drop(alive);
            self.kill_session(&info.session_id);
            return Err(format!("Failed to start terminal output: {error}"));
        }
        Ok(info)
    }

    pub fn acknowledge(&self, id: &str, through: u64) {
        let stream = self
            .registry
            .lock()
            .unwrap()
            .streams
            .get(id)
            .and_then(Weak::upgrade);
        if let Some(stream) = stream {
            stream.acknowledge(through);
        }
    }

    pub fn write_session(&self, id: &str, data: &str) -> Result<(), String> {
        self.manager.write_session(id, data)
    }

    pub fn resize_session(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.manager.resize_session(id, cols, rows)
    }

    pub fn kill_session(&self, id: &str) {
        let _lifetime = self.lifetime.read().unwrap();
        if let Some(stream) = self
            .registry
            .lock()
            .unwrap()
            .streams
            .remove(id)
            .and_then(|s| s.upgrade())
        {
            stream.close();
        }
        self.manager.kill_session(id);
    }

    pub fn retire_page(self: &Arc<Self>) {
        let ids = {
            let mut registry = self.registry.lock().unwrap();
            registry.generation += 1;
            registry
                .streams
                .drain()
                .map(|(id, stream)| {
                    if let Some(stream) = stream.upgrade() {
                        stream.close();
                    }
                    id
                })
                .collect::<Vec<_>>()
        };
        if !ids.is_empty() {
            let owner = self.clone();
            tauri::async_runtime::spawn_blocking(move || {
                for id in ids {
                    owner.kill_session(&id);
                }
            });
        }
    }

    pub fn kill_all(&self) {
        let mut alive = self.lifetime.write().unwrap();
        *alive = false;
        for (_, stream) in self.registry.lock().unwrap().streams.drain() {
            if let Some(stream) = stream.upgrade() {
                stream.close();
            }
        }
        self.manager.kill_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn batches_binary_output_limits_unacknowledged_frames_and_drains_before_exit() {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |frame| {
            tx.send(frame).unwrap();
            Ok(())
        });
        let stream = Arc::new(Stream::default());
        let worker = stream.clone();
        let join = std::thread::spawn(move || worker.pump(channel).unwrap());
        let batch = vec![0x9f; MAX_BATCH];
        for _ in 0..=WINDOW {
            stream.emit_bytes("s", &batch);
        }
        let next = || rx.recv_timeout(Duration::from_secs(3)).unwrap();
        for _ in 0..WINDOW {
            assert!(matches!(next(), InvokeResponseBody::Raw(bytes) if bytes == batch));
        }
        stream.acknowledge(WINDOW + 1); // future acknowledgements are invalid
        assert!(rx.recv_timeout(Duration::from_millis(30)).is_err());
        stream.acknowledge(4);
        assert!(matches!(next(), InvokeResponseBody::Raw(bytes) if bytes == batch));
        stream.emit_bytes("s", &[0, 255, 27]);
        stream.emit_exit(TerminalExitEvent {
            session_id: "s".into(),
            exit_code: Some(7),
        });
        assert!(matches!(next(), InvokeResponseBody::Raw(bytes) if bytes == [0, 255, 27]));
        assert!(
            matches!(next(), InvokeResponseBody::Json(json) if json.contains("\"exitCode\":7"))
        );
        join.join().unwrap();
    }

    #[test]
    fn broken_channel_retires_its_pty_without_a_page_reload() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Arc::new(DesktopTerminals::new());
        let (tx, rx) = mpsc::channel();
        let output = Channel::new(move |_| {
            let _ = tx.send(());
            Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into())
        });
        let info = owner
            .create(
                owner.generation(),
                dir.path().to_str().unwrap(),
                None,
                None,
                output,
            )
            .unwrap();
        // Some shells only produce bytes after input; others may already
        // have written a prompt and been reaped.
        let _ = owner.write_session(&info.session_id, "echo ready\r");
        rx.recv_timeout(Duration::from_secs(8)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while owner.manager.active_count() != 0 {
            assert!(
                Instant::now() < deadline,
                "the failed output pipe left its shell alive"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!owner
            .registry
            .lock()
            .unwrap()
            .streams
            .contains_key(&info.session_id));
        owner.kill_all();
    }

    #[test]
    fn retirement_unblocks_a_backpressured_pty() {
        let stream = Arc::new(Stream::default());
        stream.emit_bytes("s", &vec![1; MAX_BATCH]);
        let writer = stream.clone();
        let join = std::thread::spawn(move || writer.emit_bytes("s", b"extra"));
        stream.close();
        join.join().unwrap();
        assert_eq!(stream.pending.lock().unwrap().data.len(), MAX_BATCH);
    }
}
