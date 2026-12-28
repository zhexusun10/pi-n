//! Private, latest-frame transport. A slow view can skip any number of
//! independent paints. Neither input nor terminal data enters the Run log.
use super::*;
use crate::api_contract::{ApiError, ApiResult, ErrorCode};
use crate::execution_contract::{Command, TUI_EVENT};
use std::{
    io::{self, Cursor, Read},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, SyncSender},
    },
    time::Duration,
};
use uuid::Uuid;

const MAX_SUBSCRIBERS: usize = 16;
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
const EXPIRED: &str = "Pi terminal is no longer active";

pub(super) struct Surface {
    pub(super) component: SessionComponent,
    key: String,
    generation: String,
    area: String,
    frame: String,
    sequence: u64,
    listeners: Vec<Weak<SyncSender<()>>>,
}

impl Surface {
    #[cfg(not(feature = "fixture"))]
    pub(super) fn waiting(&self) -> bool {
        matches!(self.component, SessionComponent::Tui { focus: Some(_), .. })
    }

    fn wake(&mut self) {
        self.listeners.retain(|w| {
            let Some(tx) = w.upgrade() else { return false };
            let _ = tx.try_send(());
            true
        });
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        pending()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
        self.wake();
    }
}

fn size(value: &Value) -> Option<(u64, u64)> {
    Some((
        value["cols"].as_u64().filter(|n| (8..=240).contains(n))?,
        value["rows"].as_u64().filter(|n| (1..=64).contains(n))?,
    ))
}

pub(super) fn observe(display: &Arc<Display>, line: &str) -> bool {
    if !line.contains(TUI_EVENT) {
        return false;
    }
    let Ok(event) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    if event["type"] == "response"
        && event["id"]
            .as_str()
            .is_some_and(|s| s.starts_with(TUI_EVENT))
    {
        return true;
    }
    if event["type"] != TUI_EVENT {
        return false;
    }
    let Some(area @ ("above" | "below")) = event["area"].as_str() else {
        return true;
    };
    let Some(generation) = event["generation"]
        .as_str()
        .filter(|s| Uuid::parse_str(s).is_ok())
    else {
        return true;
    };
    let mut state = display.0.lock().unwrap_or_else(|e| e.into_inner());
    let surfaces = &mut state.surfaces;
    let existing = surfaces.iter().position(|s| s.area == area);
    if event["closed"] == true {
        if let Some(index) = existing.filter(|i| surfaces[*i].generation == generation) {
            surfaces.remove(index);
            state.changed();
        }
        return true;
    }
    let Some((cols, rows)) = size(&event) else {
        return true;
    };
    let Some(data) = event["data"].as_str().filter(|s| s.len() <= MAX_BYTES) else {
        return true;
    };
    let focus = event["focus"]
        .as_str()
        .filter(|s| Uuid::parse_str(s).is_ok())
        .map(str::to_owned);
    let key = existing
        .filter(|i| surfaces[*i].generation == generation)
        .map(|i| surfaces[i].key.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let component = SessionComponent::Tui {
        key: key.clone(),
        area: area.into(),
        focus,
        multiline: rows > 1,
    };
    let frame = format!(
        "data: {}\n\n",
        json!({"key":key,"cols":cols,"rows":rows,"data":data})
    );
    if let Some(i) = existing.filter(|i| surfaces[*i].key == key) {
        let surface = &mut surfaces[i];
        let changed = surface.component != component;
        surface.component = component;
        surface.frame = frame;
        surface.sequence += 1;
        surface.wake();
        if changed { state.changed(); }
    } else {
        if let Some(i) = existing {
            surfaces.remove(i);
        }
        pending()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.clone(), Arc::downgrade(display));
        surfaces.push(Surface {
            key,
            component,
            generation: generation.into(),
            area: area.into(),
            sequence: 1,
            frame,
            listeners: Vec::new(),
        });
        state.changed();
    }
    true
}

// Do not hold the registry lock while acquiring the host lock.
fn owner(key: &str) -> Option<View> {
    pending().lock().ok()?.get(key).cloned()
}

pub(crate) fn input(body: &Value) -> Result<(), String> {
    let key = body["key"].as_str().ok_or(EXPIRED)?;
    let display = owner(key).and_then(|w| w.upgrade()).ok_or(EXPIRED)?;
    let state = display.0.lock().map_err(|e| e.to_string())?;
    let surface = state
        .surfaces
        .iter()
        .find(|s| s.key == key)
        .ok_or(EXPIRED)?;
    let mut request = if let Some(data) = body["data"].as_str() {
        if data.is_empty()
            || data.len() > 65536
            || body.get("rows").is_some()
            || body.get("cols").is_some()
        {
            return Err("Invalid terminal input".into());
        }
        let SessionComponent::Tui {
            focus: Some(focus), ..
        } = &surface.component
        else {
            return Err(EXPIRED.into());
        };
        if body["focus"] != *focus {
            return Err(EXPIRED.into());
        }
        json!({"data":data,"focus":focus})
    } else {
        let (cols, rows) = size(body).ok_or("Invalid terminal size")?;
        if body.get("focus").is_some() {
            return Err("Unexpected focus for resize".into());
        }
        json!({"cols":cols,"rows":rows})
    };
    request["generation"] = json!(surface.generation);
    let mut frame = Command::Tui { request: &request }.command();
    frame["id"] = json!(format!("{TUI_EVENT}:{}", Uuid::new_v4()));
    state
        .input
        .as_ref()
        .ok_or(EXPIRED)?
        .send(frame.to_string())
        .map_err(|_| EXPIRED.into())
}

struct Watch {
    owner: View,
    key: String,
    seen: u64,
}

struct Frames {
    watches: Vec<Watch>,
    signal: Arc<SyncSender<()>>,
    wake: mpsc::Receiver<()>,
    bytes: Cursor<Vec<u8>>,
}

impl Drop for Frames {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) fn subscribe(body: &Value) -> ApiResult<impl Read + Send> {
    let keys: Vec<String> = serde_json::from_value(body["keys"].clone())
        .map_err(|_| ApiError::invalid("Missing surface keys"))?;
    if keys.is_empty()
        || keys.len() > 12
        || keys
            .iter()
            .enumerate()
            .any(|(i, k)| Uuid::parse_str(k).is_err() || keys[..i].contains(k))
    {
        return Err(ApiError::invalid("Invalid surface subscription"));
    }
    ACTIVE
        .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
            (n < MAX_SUBSCRIBERS).then_some(n + 1)
        })
        .map_err(|_| {
            ApiError::new(
                ErrorCode::CapacityExceeded,
                "Too many Pi display subscriptions",
            )
        })?;
    let (tx, wake) = mpsc::sync_channel(1);
    let mut frames = Frames {
        watches: vec![],
        signal: Arc::new(tx),
        wake,
        bytes: Cursor::default(),
    };
    for key in keys {
        let Some(view) = owner(&key) else { continue };
        let Some(display) = view.upgrade() else {
            continue;
        };
        let mut state = display.0.lock()?;
        let Some(surface) = state.surfaces.iter_mut().find(|s| s.key == key) else {
            continue;
        };
        surface.listeners.retain(|w| w.strong_count() > 0);
        surface.listeners.push(Arc::downgrade(&frames.signal));
        frames.watches.push(Watch {
            owner: view,
            key,
            seen: 0,
        });
    }
    if frames.watches.is_empty() {
        return Err(ApiError::missing(EXPIRED));
    }
    let _ = frames.signal.try_send(());
    Ok(frames)
}

impl Read for Frames {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if self.bytes.position() as usize == self.bytes.get_ref().len() {
            if self.watches.is_empty() || output.is_empty() {
                return Ok(0);
            }
            let _ = self.wake.recv_timeout(Duration::from_secs(5));
            let bytes = self.bytes.get_mut();
            bytes.clear();
            self.watches.retain_mut(|watch| {
                let Some(display) = watch.owner.upgrade() else {
                    return false;
                };
                let state = display.0.lock().unwrap_or_else(|e| e.into_inner());
                let Some(s) = state.surfaces.iter().find(|s| s.key == watch.key) else {
                    return false;
                };
                if watch.seen != s.sequence {
                    bytes.extend_from_slice(s.frame.as_bytes());
                    watch.seen = s.sequence;
                }
                true
            });
            if bytes.is_empty() {
                bytes.extend_from_slice(b": keepalive\n\n");
            }
            self.bytes.set_position(0);
        }
        self.bytes.read(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_frames_replay_the_latest_paint_and_reject_retired_input() {
        let display = Arc::new(Display::default());
        let view = Arc::downgrade(&display);
        let (tx, rx) = mpsc::channel();
        display.attach(tx);
        let generation = Uuid::new_v4().to_string();
        let focus = Uuid::new_v4().to_string();
        let mut event = json!({"type":TUI_EVENT, "generation":generation, "area":"above",
            "focus":focus,"cols":80,"rows":2,"data":"private screen"});
        assert!(display.observe(&event.to_string()));
        let metadata = json!(snapshot(&view));
        assert!(!metadata.to_string().contains("private screen"));
        let key = metadata[0]["key"].clone();
        let subscription = json!({"keys":[key]});
        let mut stream = subscribe(&subscription).unwrap();
        for paint in ["old", "latest"] {
            event["data"] = json!(paint);
            assert!(display.observe(&event.to_string()));
        }
        let read = |r: &mut dyn Read| {
            let mut buf = [0u8; 1024];
            let n = r.read(&mut buf).unwrap();
            let line = std::str::from_utf8(&buf[..n])
                .unwrap()
                .trim()
                .strip_prefix("data: ")
                .unwrap();
            serde_json::from_str::<Value>(line).unwrap()
        };
        assert_eq!(read(&mut stream)["data"], "latest");
        assert_eq!(
            read(&mut subscribe(&subscription).unwrap())["data"],
            "latest"
        );
        let input_frame = json!({"key":key,"focus":focus,"data":"键"});
        input(&input_frame).unwrap();
        let command: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert!(command["message"].as_str().unwrap().contains(&generation));
        assert!(display.observe(&json!({"type":"response","id":command["id"]}).to_string()));
        event["focus"] = Value::Null;
        assert!(display.observe(&event.to_string()));
        assert!(input(&input_frame).is_err());
        assert!(input(&json!({"key":key,"cols":0,"rows":8})).is_err());
        input(&json!({"key":key,"cols":120,"rows":12})).unwrap();
        rx.try_recv().unwrap();
        event["generation"] = json!(Uuid::new_v4().to_string());
        event["focus"] = json!(focus);
        assert!(display.observe(&event.to_string()));
        assert!(display.observe(
            &json!({"type":TUI_EVENT,"generation":generation,"area":"above","closed":true})
                .to_string()
        ));
        assert!(input(&input_frame).is_err());
        assert!(subscribe(&subscription).is_err());
        let current = json!(snapshot(&view));
        assert!(current[0]["key"].is_string());
        assert_ne!(current[0]["key"], key);
        display.clear();
        assert!(snapshot(&view).is_empty());
        assert!(rx.try_recv().is_err());
    }
}
