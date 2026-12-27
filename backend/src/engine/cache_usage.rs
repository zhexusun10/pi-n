//! Only usage records bypass the parked-output filter. Never wait on a Run
//! mutex, disk I/O or a full writer queue on the Pi stdout thread.
use super::PiRequest;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{mpsc, OnceLock},
};

#[derive(Clone)]
pub(super) struct Owner {
    root: PathBuf,
    run: String,
    session: String,
}

type Batch = (Owner, Vec<Value>);
type Sink = fn(&Path, &str, &str, &[Value]) -> Result<(), String>;
static SINK: OnceLock<Sink> = OnceLock::new();
static SENDER: OnceLock<Option<mpsc::SyncSender<Batch>>> = OnceLock::new();

/// Install the application-side sink without depending on its HTTP adapter.
/// No directory lease or live Run is retained by the observer.
pub(crate) fn register_cache_usage(sink: Sink) {
    let _ = SINK.set(sink);
}

fn start_writer(sink: Sink) -> Option<mpsc::SyncSender<Batch>> {
    let (tx, rx) = mpsc::sync_channel::<Batch>(256);
    std::thread::Builder::new()
        .name("pi-n-cache-usage".into())
        .spawn(move || {
            while let Ok((owner, entries)) = rx.recv() {
                if let Err(error) = sink(&owner.root, &owner.run, &owner.session, &entries) {
                    eprintln!("[Pi^n] Cache refresh accounting unavailable: {error}");
                }
            }
        })
        .ok()?;
    Some(tx)
}

impl Owner {
    pub(super) fn new(root: PathBuf, run: &str, session: &str) -> Self {
        Self {
            root,
            run: run.into(),
            session: session.into(),
        }
    }

    pub(super) fn for_request(request: &PiRequest<'_>) -> Option<Self> {
        let run = request.binding.run_id.as_deref()?;
        Some(Self::new(
            request.session_dir.parent()?.parent()?.into(),
            run,
            request.session_id?,
        ))
    }

    /// Suppress reconciliation frames, never the ordinary live notice.
    pub(super) fn observe(&self, line: &str) -> bool {
        let replay_line = line.starts_with(r#"{"type":"pi_n_warm_replay""#);
        if line.len() > 64 * 1024 || !line.contains("\"cache_warm\"") {
            return replay_line;
        }
        let Ok(mut event) = serde_json::from_str::<Value>(line) else {
            return replay_line;
        };
        let replay = event["type"] == "pi_n_warm_replay";
        let entries = if replay {
            if event["run"] != self.run || event["session"] != self.session {
                return true;
            }
            let Value::Array(batch) = event["entries"].take() else {
                return true;
            };
            batch
        } else if event["type"] == "entry_appended"
            && event["entry"]["type"] == "usage"
            && event["entry"]["kind"] == "cache_warm"
        {
            vec![event["entry"].take()]
        } else {
            return false;
        };
        let Some(&sink) = SINK.get() else {
            return replay;
        };
        if !SENDER
            .get_or_init(|| start_writer(sink))
            .as_ref()
            .is_some_and(|tx| tx.try_send((self.clone(), entries)).is_ok())
        {
            eprintln!("[Pi^n] Cache refresh accounting deferred until session resume");
        }
        replay
    }
}
