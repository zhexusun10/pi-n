//! The Pi host owns the display, including while command/turn delivery is
//! parked. The stdout reader and browser indexes only hold weak views. Even
//! a service inheriting the pipe cannot extend the lifetime of the host UI.
use crate::api_contract::{DisplayRead, HomeDisplay, SessionComponent};
use crate::committed::RuntimeNotice::SessionUiChanged;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{mpsc::Sender, Arc, Mutex, OnceLock, Weak},
};

mod editor;
pub(crate) mod tui;
pub(crate) use editor::send as editor;

// Bound resident memory and each browser response independently of update rate.
const MAX_ITEMS: usize = 128;
const MAX_BYTES: usize = 256 * 1024;

#[derive(Default)]
pub(super) struct Display(Mutex<Contents>);

impl Drop for Display {
    fn drop(&mut self) {
        let state = self.0.get_mut().unwrap_or_else(|e| e.into_inner());
        if !state.items.is_empty() || state.editor.component.is_some() || !state.surfaces.is_empty() {
            state.changed();
        }
    }
}

#[derive(Default)]
struct Contents {
    // Random, observation-only scope. Never expose a session, RPC key or
    // interaction handle on the shared event stream.
    scope: OnceLock<uuid::Uuid>,
    revision: u64,
    surfaces: Vec<tui::Surface>,
    editor: editor::Editor,
    items: Vec<SessionComponent>,
    fast_mode: Option<String>,
    input: Option<Sender<String>>,
    command: Option<CommandRoute>,
}

// Routing outlives a cancelled poller. Only the matching reply on stdout
// proves that Pi has stopped producing dialogs for this invocation.
struct CommandRoute {
    id: String,
    abandoned: bool,
}

impl Contents {
    fn changed(&mut self) {
        self.revision += 1;
        if let Some(scope) = self.scope.get() {
            SessionUiChanged(Some(*scope)).publish();
        }
    }

    fn items(&self) -> Vec<SessionComponent> {
        self.items.iter().chain(self.editor.component.iter())
            .chain(self.surfaces.iter().map(|s| &s.component)).cloned().collect()
    }
}

impl SessionComponent {
    fn matches(&self, widget: bool, key: &str) -> bool {
        match self {
            Self::Widget { key: k, .. } => widget && k == key,
            Self::Status { key: k, .. } => !widget && k == key,
            Self::Interaction { .. } | Self::Editor { .. } | Self::Tui { .. } => false,
        }
    }

    fn bytes(&self) -> usize {
        match self {
            Self::Editor { .. } | Self::Tui { .. } => 0, // Separate bounded capability records.
            Self::Status { key, text } => key.len() + text.len(),
            Self::Interaction { key, request } => key.len() + request.to_string().len(),
            Self::Widget { key, lines, .. } => key.len() + lines.iter()
                .map(|s| std::mem::size_of::<String>() + s.len()).sum::<usize>(),
        }
    }
}

impl Display {
    #[cfg(not(feature = "fixture"))]
    pub(super) fn waiting_for_user(&self) -> bool {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.surfaces.iter().any(tui::Surface::waiting) || state.items.iter().any(|item| {
            matches!(item, SessionComponent::Interaction { request, .. }
                if matches!(request["method"].as_str(), Some("input" | "editor" | "confirm" | "select")))
        })
    }

    pub(super) fn attach(&self, input: Sender<String>) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).input = Some(input);
    }

    pub(super) fn try_start_command(&self, id: &str) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.command.is_some() { return false; }
        state.command = Some(CommandRoute { id: id.into(), abandoned: false });
        true
    }

    #[cfg(not(feature = "fixture"))]
    pub(super) fn abandon_command(&self, id: &str) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(route) = state.command.as_mut().filter(|route| route.id == id) {
            route.abandoned = true;
        }
    }

    pub(super) fn command_completed(&self, id: &str) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.command.as_ref().is_some_and(|route| route.id == id) { state.command = None; }
    }

    // Observe the acknowledgement on the pipe, before the consumer can park
    // or poll. Even two adjacent lines can belong to different lifetimes.
    pub(super) fn observe(self: &Arc<Self>, line: &str) -> bool {
        if tui::observe(self, line) { return true; }
        if editor::observe(self, line) { return true; }
        if line.contains(crate::execution_contract::STARTUP_DISMISS) {
            if let Ok(event) = serde_json::from_str::<Value>(line) {
                if event["type"] == crate::execution_contract::STARTUP_DISMISS {
                    let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(i) = state.items.iter().position(|item| matches!(item,
                        SessionComponent::Interaction { request, .. } if request["id"] == event["id"]
                            && matches!(request["method"].as_str(), Some("select" | "confirm" | "input" | "editor"))))
                    {
                        remove_interaction(&mut state, i);
                    }
                    return true;
                }
            }
        }
        if line.contains("\"response\"") && self.0.lock().unwrap_or_else(|e| e.into_inner()).command.is_some() {
            if let Ok(reply) = serde_json::from_str::<Value>(line) {
                if reply["type"] == "response" {
                    if let Some(id) = reply["id"].as_str() { self.command_completed(id); }
                    return false;
                }
            }
        }
        if !line.contains("extension_ui_request") {
            return false;
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else { return false };
        if event["type"] != "extension_ui_request" {
            return false;
        }
        let (widget, key, content) = match event["method"].as_str() {
            Some("setWidget") => (true, &event["widgetKey"], &event["widgetLines"]),
            Some("setStatus") => (false, &event["statusKey"], &event["statusText"]),
            Some("notify" | "select" | "input" | "confirm" | "editor" | "set_editor_text") => {
                return self.interaction(event, line.len());
            }
            _ => return false,
        };
        let Some(key) = key.as_str() else { return true };
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        // The bundled speed control already has its own display in the composer.
        if !widget && key == crate::pi_extensions::fast_id() {
            state.fast_mode = content.as_str()
                .filter(|s| matches!(*s, "fast" | "ultra" | "off")).map(str::to_owned);
            return true;
        }
        let items = &mut state.items;
        let index = items.iter().position(|item| item.matches(widget, key));
        if content.is_null() || content.as_array().is_some_and(Vec::is_empty) || content == "" {
            if let Some(index) = index {
                items.remove(index);
                state.changed();
            }
            return true;
        }
        if (index.is_none() && items.len() >= MAX_ITEMS) || line.len() > MAX_BYTES {
            return true;
        }
        let next = if widget {
            let Some(lines) = content.as_array() else { return true };
            if lines.len() > MAX_BYTES / std::mem::size_of::<String>() || !lines.iter().all(Value::is_string) {
                return true;
            }
            SessionComponent::Widget {
                key: key.into(),
                lines: lines.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                below: event["widgetPlacement"] == "belowEditor",
            }
        } else {
            let Some(text) = content.as_str() else { return true };
            SessionComponent::Status { key: key.into(), text: text.into() }
        };
        let used = items.iter().map(SessionComponent::bytes).sum::<usize>();
        let old = index.map_or(0, |i| items[i].bytes());
        if used - old + next.bytes() <= MAX_BYTES {
            match index {
                Some(i) if items[i] == next => return true,
                Some(i) => items[i] = next,
                None => items.push(next),
            }
            state.changed();
        }
        true
    }

    fn interaction(self: &Arc<Self>, mut event: Value, bytes: usize) -> bool {
        let Some(id) = event["id"].as_str().filter(|s| !s.is_empty()) else { return false };
        if event["method"] == "confirm" && event["title"] == crate::execution_contract::FILE_EVIDENCE {
            return false;
        }
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        // A live command consumes its own dialogs. After cancellation there
        // may be no more polls; answer on the pipe rather than leaking the
        // request into the next command or leaving the handler suspended.
        if state.command.as_ref().is_some_and(|route| !route.abandoned) { return false; }
        if state.command.is_some() || state.items.len() >= MAX_ITEMS
            || bytes + 36 + state.items.iter().map(SessionComponent::bytes).sum::<usize>() > MAX_BYTES
        {
            if !matches!(event["method"].as_str(), Some("notify" | "set_editor_text")) {
                if let Some(tx) = &state.input {
                    let _ = tx.send(json!({"type":"extension_ui_response","id":id,"cancelled":true}).to_string());
                }
            }
            return true;
        }
        event.as_object_mut().unwrap().retain(|field, value| match field.as_str() {
            "type" | "id" | "method" | "title" | "message" | "placeholder" | "text" | "prefill" | "notifyType" | "editorRevision" => value.is_string(),
            "timeout" | "caret" => value.is_u64(),
            "options" => value.as_array().is_some_and(|items| items.iter().all(Value::is_string)),
            _ => false,
        });
        let key = uuid::Uuid::new_v4().to_string();
        let mut pending = pending().lock().unwrap_or_else(|e| e.into_inner());
        pending.retain(|_, owner| owner.strong_count() != 0);
        pending.insert(key.clone(), Arc::downgrade(self));
        state.items.push(SessionComponent::Interaction { key, request: event });
        state.changed();
        true
    }

    pub(super) fn clear(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let visible = !state.items.is_empty() || state.editor.component.is_some() || !state.surfaces.is_empty();
        if visible {
            let mut pending = pending().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(SessionComponent::Editor { key, .. }) = &state.editor.component {
                pending.remove(key);
            }
            for item in &state.items {
                if let SessionComponent::Interaction { key, .. } = item { pending.remove(key); }
            }
        }
        // Preserve scope on clear: subsequent widgets must still wake this reader.
        let old = std::mem::take(&mut *state);
        state.scope = old.scope;
        state.revision = old.revision;
        if visible { state.changed(); }
    }

    #[cfg(not(feature = "fixture"))]
    pub(super) fn fast_mode(&self) -> Option<String> {
        self.0.lock().ok()?.fast_mode.clone()
    }

    #[cfg(not(feature = "fixture"))]
    pub(super) fn clear_home_fast_mode(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).fast_mode = None;
    }

    pub(super) fn bind(self: &Arc<Self>, run: &str, node_session: Option<&str>) {
        let mut runs = RUNS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        runs.retain(|_, view| view.strong_count() != 0);
        let key = (run.into(), node_session.map(str::to_owned));
        let view = Arc::downgrade(self);
        if runs.get(&key).is_some_and(|previous| previous.ptr_eq(&view)) { return; }
        runs.insert(key, view);
        // An empty or replaced binding has no common display scope.
        SessionUiChanged(None).publish();
    }
}

// The Planner is addressed by Run. Direct and graph nodes also require their
// exact Pi session. This index spans changes of execution and RPC instance.
pub(super) type View = Weak<Display>;

fn pending() -> &'static Mutex<HashMap<String, View>> {
    static PENDING: OnceLock<Mutex<HashMap<String, View>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

// The random receipt is scoped to this exact request and process. Never take
// an RPC method, input channel or Pi request identity from the browser.
pub(crate) fn respond(key: &str, answer: &Value) -> Result<(), String> {
    let display = pending().lock().map_err(|e| e.to_string())?
        .get(key).and_then(View::upgrade).ok_or("Extension request expired")?;
    let mut state = display.0.lock().map_err(|e| e.to_string())?;
    let (index, request) = state.items.iter().enumerate().find_map(|(i, item)| match item {
        SessionComponent::Interaction { key: stored, request } if stored == key => Some((i, request)),
        _ => None,
    }).ok_or("Extension request already answered")?;
    if !matches!(request["method"].as_str(), Some("notify" | "set_editor_text")) {
        let mut reply = json!({"type":"extension_ui_response","id":request["id"]});
        if answer["cancelled"] == true {
            reply["cancelled"] = json!(true);
        } else if request["method"] == "confirm" {
            reply["confirmed"] = json!(answer["confirmed"].as_bool().ok_or("Invalid confirmation")?);
        } else {
            reply["value"] = json!(answer["value"].as_str().ok_or("Invalid extension answer")?);
        }
        state.input.as_ref().ok_or("Pi RPC input closed")?.send(reply.to_string()).map_err(|_| "Pi RPC input closed")?;
    }
    remove_interaction(&mut state, index);
    Ok(())
}

fn remove_interaction(state: &mut Contents, index: usize) {
    if let SessionComponent::Interaction { key, .. } = state.items.remove(index) {
        pending().lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        state.changed();
    }
}
type RunKey = (String, Option<String>);
static RUNS: OnceLock<Mutex<HashMap<RunKey, View>>> = OnceLock::new();

// Compare under the same lock(s) as the copied items. Role order and
// absence are part of the cursor, even when both displays are empty.
fn read<T>(states: &[Option<&Contents>], previous: Option<&str>, copy: impl FnOnce() -> T) -> DisplayRead<T> {
    let mut scopes = Vec::new();
    let version = states.iter().map(|state| match state {
        None => "-".to_owned(),
        Some(state) => {
            let scope = state.scope.get_or_init(uuid::Uuid::new_v4).to_string();
            let token = format!("{scope}:{}", state.revision);
            scopes.push(scope);
            token
        }
    }).collect::<Vec<_>>().join(",");
    let display = (previous != Some(version.as_str())).then(copy);
    DisplayRead { version, scopes, display }
}

#[cfg(feature = "fixture")]
pub(crate) fn empty_home(previous: Option<&str>) -> DisplayRead<HomeDisplay> {
    home(&View::new(), &View::new(), previous)
}

pub(super) fn home(serial: &View, graph: &View, previous: Option<&str>) -> DisplayRead<HomeDisplay> {
    // Home owns two distinct Pi hosts. Lock in role order only.
    let serial = serial.upgrade();
    let graph = graph.upgrade();
    let serial = serial.as_ref().map(|d| d.0.lock().unwrap_or_else(|e| e.into_inner()));
    let graph = graph.as_ref().map(|d| d.0.lock().unwrap_or_else(|e| e.into_inner()));
    let (serial, graph) = (serial.as_deref(), graph.as_deref());
    read(&[serial, graph], previous, || HomeDisplay {
        serial: serial.map(Contents::items).unwrap_or_default(),
        graph: graph.map(Contents::items).unwrap_or_default(),
    })
}

fn run_view(run: &str, node_session: Option<&str>) -> Option<Arc<Display>> {
    RUNS.get()?.lock().unwrap_or_else(|e| e.into_inner())
        .get(&(run.into(), node_session.map(str::to_owned))).and_then(View::upgrade)
}

// An admitted Home is already a Run display while Pi is waiting for its
// first writer. Never consult the Home registry by Run ID.
#[cfg(not(feature = "fixture"))]
pub(crate) fn admitted_fast_mode(run: &str) -> Option<String> {
    run_view(run, Some(run)).or_else(|| run_view(run, None))?.fast_mode()
}

pub(crate) fn run_display(run: &str, node_session: Option<&str>, previous: Option<&str>) -> DisplayRead<Vec<SessionComponent>> {
    let display = run_view(run, node_session);
    let state = display.as_ref().map(|d| d.0.lock().unwrap_or_else(|e| e.into_inner()));
    read(&[state.as_deref()], previous, || state.as_deref().map(Contents::items).unwrap_or_default())
}

#[cfg(test)]
pub(crate) fn for_run(run: &str, node_session: Option<&str>) -> Vec<SessionComponent> {
    run_display(run, node_session, None).display.unwrap()
}

#[cfg(test)]
fn snapshot(view: &View) -> Vec<SessionComponent> {
    view.upgrade().map(|d| d.0.lock().unwrap().items()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn display_reads_skip_unchanged_items_and_track_binding_and_role_changes() {
        let run = uuid::Uuid::new_v4().to_string();
        let a = Arc::new(Display::default());
        let b = Arc::new(Display::default());
        let va = Arc::downgrade(&a);
        let vb = Arc::downgrade(&b);
        let missing = run_display(&run, None, None);
        a.bind(&run, None);
        let first = run_display(&run, None, Some(&missing.version));
        assert!(first.display.unwrap().is_empty());
        assert_eq!(first.scopes.len(), 1);
        assert!(!first.version.contains(&run));
        assert!(run_display(&run, None, Some(&first.version)).display.is_none());
        let both = home(&va, &vb, None);
        assert_eq!(both.scopes.len(), 2);
        let input = json!({"type":"extension_ui_request","method":"setStatus","statusKey":"key","statusText":"text"}).to_string();
        b.observe(&input);
        assert!(run_display(&run, None, Some(&first.version)).display.is_none());
        let changed = home(&va, &vb, Some(&both.version));
        assert_eq!(changed.display.unwrap().graph.len(), 1);
        b.observe(&input);
        assert!(home(&va, &vb, Some(&changed.version)).display.is_none());
        b.clear();
        assert!(home(&va, &vb, Some(&changed.version)).display.unwrap().graph.is_empty());
        b.bind(&run, None);
        assert_ne!(run_display(&run, None, Some(&first.version)).scopes, first.scopes);
    }

    #[test]
    fn async_ui_survives_ack_and_replies_only_to_the_original_process() {
        let display = Arc::new(Display::default());
        let view = Arc::downgrade(&display);
        let (tx, rx) = std::sync::mpsc::channel();
        display.attach(tx);
        let request = |method, id| json!({"type":"extension_ui_request", "method":method,
            "id":id,"title":"Choose","private":"not UI","message":"ready"}).to_string();
        assert!(display.observe(&request("notify", "startup")));
        assert!(display.try_start_command("rpc"));
        assert!(!display.observe(&request("input", "in-command")));
        assert!(!display.observe(&json!({"type":"response","id":"different"}).to_string()));
        assert!(!display.try_start_command("competing"));
        assert!(!display.observe(&request("notify", "in-command")));
        assert!(!display.observe(&json!({"type":"response","id":"rpc"}).to_string()));
        assert!(display.observe(&request("confirm", "after")));
        assert!(display.observe(&request("set_editor_text", "editor")));
        let batch = json!(snapshot(&view));
        assert_eq!(batch.as_array().unwrap().len(), 3);
        assert!(!batch.to_string().contains("not UI"));
        let key = |i: usize| batch[i]["key"].as_str().unwrap();
        respond(key(0), &json!({})).unwrap();
        assert!(rx.try_recv().is_err());
        assert!(respond(key(1), &json!({"value":"yes"})).is_err());
        respond(key(1), &json!({"id":"forged","type":"prompt","confirmed":true})).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&rx.recv().unwrap()).unwrap(),
            json!({"type":"extension_ui_response","id":"after","confirmed":true}));
        assert!(respond(key(1), &json!({"confirmed":true})).is_err());
        display.clear();
        assert!(respond(key(2), &json!({})).is_err());
        assert!(snapshot(&view).is_empty());
    }

    #[test]
    fn cancelling_startup_removes_only_its_own_question_and_receipt() {
        let display = Arc::new(Display::default());
        let view = Arc::downgrade(&display);
        let (tx, rx) = std::sync::mpsc::channel();
        display.attach(tx);
        for id in ["expired", "next"] {
            assert!(display.observe(&json!({"type":"extension_ui_request","method":"confirm",
                "id":id,"title":"Choose","message":"ready"}).to_string()));
        }
        let batch = json!(snapshot(&view));
        let cancel = json!({"type":crate::execution_contract::STARTUP_DISMISS, "id":"expired"});
        assert!(display.observe(&cancel.to_string()));
        assert!(display.observe(&cancel.to_string()));
        assert_eq!(json!(snapshot(&view)), json!([batch[1]]));
        let answer = json!({"confirmed":true});
        assert!(respond(batch[0]["key"].as_str().unwrap(), &answer).is_err());
        respond(batch[1]["key"].as_str().unwrap(), &answer).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&rx.try_recv().unwrap()).unwrap()["id"], "next");
        assert!(rx.try_recv().is_err());
        assert!(snapshot(&view).is_empty());
    }

    #[test]
    fn internal_tool_observations_are_never_presented_as_user_questions() {
        let display = Arc::new(Display::default());
        let line = json!({"type":"extension_ui_request", "method":"confirm","id":"internal",
            "title":crate::execution_contract::FILE_EVIDENCE,"message":"tool data"});
        assert!(!display.observe(&line.to_string()));
        assert!(snapshot(&Arc::downgrade(&display)).is_empty());
    }

    #[test]
    fn coalesces_by_kind_and_key_without_replaying_invocation_events() {
        let display = Arc::new(Display::default());
        let view = Arc::downgrade(&display);
        let event = |mut event: Value| {
            event["type"] = json!("extension_ui_request");
            display.observe(&event.to_string())
        };
        for method in ["notify", "set_editor_text", "input", "confirm"] {
            assert!(!event(json!({"method":method, "text":"private"})));
        }
        assert!(!display.observe(&json!({"type":"message_update","text":"extension_ui_request"}).to_string()));
        assert!(event(json!({"method":"setStatus","statusKey":"shared","statusText":"busy"})));
        for index in 0..500 {
            assert!(event(json!({"method":"setWidget","widgetKey":"shared",
                "widgetLines":[index.to_string(), "line 2"], "widgetPlacement":"belowEditor"})));
        }
        assert_eq!(json!(snapshot(&view)), json!([
            {"kind":"status", "key":"shared", "text":"busy"},
            {"kind":"widget", "key":"shared", "lines":["499","line 2"], "below":true}
        ]));
        assert!(event(json!({"method":"setWidget","widgetKey":"shared"})));
        assert_eq!(snapshot(&view).len(), 1);
        assert!(event(json!({"method":"setStatus","statusKey":"shared"})));
        assert!(snapshot(&view).is_empty());
    }

    #[test]
    fn capacity_does_not_prevent_replacement_or_removal() {
        let display = Arc::new(Display::default());
        let update = |key: usize, text: Option<&str>| {
            display.observe(&json!({"type":"extension_ui_request", "method":"setStatus",
                "statusKey":key.to_string(), "statusText":text}).to_string())
        };
        for i in 0..=MAX_ITEMS { update(i, Some("a")); }
        update(0, Some("updated"));
        update(1, Some(&"x".repeat(MAX_BYTES)));
        let items = json!(snapshot(&Arc::downgrade(&display)));
        assert_eq!(items.as_array().unwrap().len(), MAX_ITEMS);
        assert_eq!(items[0]["text"], "updated");
        assert_eq!(items[1]["text"], "a");
        update(0, None);
        assert_eq!(snapshot(&Arc::downgrade(&display)).len(), MAX_ITEMS - 1);
    }

    #[test]
    fn replacing_or_closing_a_host_retires_its_exact_run_view() {
        let run = uuid::Uuid::new_v4().to_string();
        let display = Arc::new(Display::default());
        display.bind(&run, Some("node"));
        display.observe(&json!({"type":"extension_ui_request","method":"setStatus",
            "statusKey":"k","statusText":"busy"}).to_string());
        assert_eq!(for_run(&run, Some("node")).len(), 1);
        assert!(for_run(&run, None).is_empty());
        assert!(for_run(&run, Some("other")).is_empty());
        let next = Arc::new(Display::default());
        next.bind(&run, Some("node"));
        assert!(for_run(&run, Some("node")).is_empty());
        display.bind(&run, None);
        assert_eq!(for_run(&run, None).len(), 1);
        drop(display);
        assert!(for_run(&run, None).is_empty());
    }
}
