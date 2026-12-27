//! Editor traffic is private to one bound extension runner. It bypasses
//! the turn queue and is never written to the transcript or the Run store.
use super::*;
use crate::execution_contract::{Command, EDITOR_EVENT};
use std::{sync::mpsc, time::Duration};
use uuid::Uuid;

const EXPIRED: &str = "Pi editor is no longer attached";

#[derive(Default)]
pub(super) struct Editor {
    pub(super) component: Option<SessionComponent>,
    generation: String,
    replies: HashMap<String, Sender<Value>>,
}

fn strings(value: &Value) -> Option<Vec<String>> {
    let list = value.as_array()?;
    if list.len() > 4096 { return None; }
    list.iter().map(|item| item.as_str().map(str::to_owned)).collect()
}

pub(super) fn observe(display: &Arc<Display>, line: &str) -> bool {
    if !line.contains(EDITOR_EVENT) { return false; }
    let Ok(event) = serde_json::from_str::<Value>(line) else { return false; };
    // Pi emits a normal acknowledgement as well. Its disposition is not
    // a user input receipt and must never affect turn settlement.
    if event["type"] == "response" && event["id"].as_str().is_some_and(|id| id.starts_with(EDITOR_EVENT)) {
        return true;
    }
    if event["type"] != EDITOR_EVENT { return false; }
    let mut state = display.0.lock().unwrap_or_else(|e| e.into_inner());
    let editor = &mut state.editor;
    if let Some(id) = event["id"].as_str() {
        if let Some(tx) = editor.replies.remove(id) {
            if line.len() <= MAX_BYTES * 4 { let _ = tx.send(event["result"].clone()); }
        }
        return true;
    }
    let Some(generation) = event["generation"].as_str() else { return true };
    if line.len() > MAX_BYTES || Uuid::parse_str(generation).is_err() { return true; }
    let (Some(shortcuts), Some(triggers), Some(arguments)) =
        (strings(&event["shortcuts"]), strings(&event["triggers"]), strings(&event["arguments"]))
    else { return true };
    let key = match &editor.component {
        Some(SessionComponent::Editor { key, .. }) if editor.generation == generation => key.clone(),
        _ => {
            let mut owners = pending().lock().unwrap_or_else(|e| e.into_inner());
            owners.retain(|_, view| view.strong_count() > 0);
            if let Some(SessionComponent::Editor { key, .. }) = &editor.component { owners.remove(key); }
            let key = Uuid::new_v4().to_string();
            owners.insert(key.clone(), Arc::downgrade(display));
            editor.generation = generation.into();
            editor.replies.clear();
            key
        }
    };
    let component = SessionComponent::Editor { key, shortcuts, triggers, arguments,
        providers: event["providers"] == true, terminal: event["terminal"] == true };
    if editor.component.as_ref() != Some(&component) {
        editor.component = Some(component);
        SessionUiChanged.publish();
    }
    true
}

pub(crate) fn send(key: &str, request: &Value) -> Result<Value, String> {
    let Some(kind @ ("sync" | "key" | "suggest" | "apply")) = request["kind"].as_str() else {
        return Err("Unknown editor operation".into());
    };
    if request.to_string().len() > MAX_BYTES * 4 || !request["text"].is_string()
        || !request["revision"].is_string() || !request["start"].is_u64() || !request["end"].is_u64() {
        return Err("Invalid editor input".into());
    }
    let weak = pending().lock().map_err(|e| e.to_string())?.get(key).cloned().ok_or(EXPIRED)?;
    let id = Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    {
        let display = weak.upgrade().ok_or(EXPIRED)?;
        let mut state = display.0.lock().map_err(|e| e.to_string())?;
        if !matches!(&state.editor.component, Some(SessionComponent::Editor { key: current, .. }) if current == key) {
            return Err(EXPIRED.into());
        }
        if state.editor.replies.len() >= 16 && kind != "sync" { return Err("Pi editor busy".into()); }
        let input = state.input.as_ref().ok_or(EXPIRED)?;
        let mut request = request.clone();
        request["generation"] = json!(state.editor.generation);
        let mut command = Command::Editor { id: &id, request: &request }.command();
        command["id"] = json!(format!("{EDITOR_EVENT}:{id}"));
        input.send(command.to_string()).map_err(|_| EXPIRED)?;
        if kind == "sync" { return Ok(Value::Null); }
        state.editor.replies.insert(id.clone(), tx);
    }
    // Never hold a host or session lock across an async completion provider.
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(result) if result.is_object() => Ok(result),
        _ => {
            if let Some(display) = weak.upgrade() {
                display.0.lock().unwrap_or_else(|e| e.into_inner()).editor.replies.remove(&id);
            }
            Err("Pi editor request expired".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_keys_expire_with_their_runner_and_cannot_answer_dialogs() {
        let display = Arc::new(Display::default());
        let (tx, rx) = mpsc::channel();
        display.attach(tx);
        let bind = |generation: &str, terminal: bool| {
            assert!(display.observe(&json!({"type":EDITOR_EVENT, "generation":generation,
                "shortcuts":["ctrl+alt+z"], "triggers":[], "arguments":[], "terminal":terminal}).to_string()));
            let view = snapshot(&Arc::downgrade(&display));
            assert_eq!(view.len(), 1);
            json!(view)[0]["key"].as_str().unwrap().to_owned()
        };
        let first = Uuid::new_v4().to_string();
        let key = bind(&first, false);
        assert_eq!(bind(&first, true), key);
        assert!(respond(&key, &json!({"value":"wrong channel"})).is_err());
        let draft = json!({"kind":"sync","text":"private draft","start":1,"end":1,
            "revision":"a","client":"one","sequence":1});
        send(&key, &draft).unwrap();
        let frame = rx.try_recv().unwrap();
        assert!(frame.contains(&first));
        assert!(!json!(snapshot(&Arc::downgrade(&display))).to_string().contains("private draft"));
        let replacement = bind(&Uuid::new_v4().to_string(), false);
        assert_ne!(key, replacement);
        assert!(send(&key, &draft).is_err());
        display.clear();
        assert!(send(&replacement, &draft).is_err());
        assert!(rx.try_recv().is_err());
    }
}
