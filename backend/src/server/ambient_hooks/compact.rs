//! File syntax for new Hooks. Normalize once into the same dispatch path as
//! existing manifests. A producer is never allowed to choose its own origin.
use super::*;
use std::time::Duration;

mod explain;

const BUILTIN: &str = "pi:";
pub(super) const DEFAULT_RESTART_DELAY_MS: u64 = 2_000;

fn default_restart_delay_ms() -> u64 {
    DEFAULT_RESTART_DELAY_MS
}

fn is_default_restart_delay(ms: &u64) -> bool {
    *ms == DEFAULT_RESTART_DELAY_MS
}

impl Definition {
    pub(super) fn restart_delay_ms(&self) -> u64 {
        self.compact.restart_delay_ms
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum Many<T> {
    List(Vec<T>),
    One(T),
}
impl<T> Many<T> {
    fn items(self) -> Vec<T> {
        match self {
            Self::List(items) => items,
            Self::One(item) => vec![item],
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum Selector {
    Type(String),
    Filter {
        event: String,
        #[serde(flatten)]
        fields: Map<String, Value>,
    },
}
impl Selector {
    fn pattern(&self) -> &str {
        match self {
            Self::Type(s) | Self::Filter { event: s, .. } => s,
        }
    }
    fn accepts(&self, event: &HookEvent) -> bool {
        let pattern = self.pattern();
        pattern.starts_with(BUILTIN) == event.kind.starts_with(BUILTIN)
            && wake::matches(pattern, &event.kind)
            && match self {
                Self::Type(_) => true,
                Self::Filter { fields, .. } => {
                    fields.iter().all(|(k, v)| event.payload.get(k) == Some(v))
                }
            }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Program {
    Script(String),
    Command {
        program: String,
        #[serde(default)]
        args: Vec<String>,
    },
}
impl Program {
    pub fn script(&self) -> Option<&str> {
        match self {
            Self::Script(s) => Some(s),
            _ => None,
        }
    }
    fn validate(&self) -> Result<(), String> {
        let path = match self {
            Self::Script(s) => s,
            Self::Command { program, args } => {
                if args.iter().any(|s| s.contains('\0')) {
                    return Err("Invalid Hook argument".into());
                }
                program
            }
        };
        if path.trim().is_empty() || path.contains('\0') {
            return Err("Missing Hook program or script".into());
        }
        Ok(())
    }
}

// stdout was historically discarded. Never turn an existing listener's logs
// into actions just because they happen to look like events.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Listener {
    Pipe { stdout: Program },
    Http(Program),
}

impl Listener {
    pub fn program(&self) -> &Program {
        match self {
            Self::Pipe { stdout } | Self::Http(stdout) => stdout,
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Message {
    Text(String),
    Template {
        text: String,
        #[serde(default)]
        inputs: inputs::Inputs,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Planner {
    model: Option<String>,
    thinking: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Target {
    Run(String),
    Settings {
        #[serde(default, deserialize_with = "present")]
        run: Option<String>,
        #[serde(default, deserialize_with = "present")]
        mode: Option<Mode>,
        model: Option<String>,
        thinking: Option<String>,
        planner: Option<Planner>,
    },
}

impl Target {
    fn apply(self, def: &mut Definition, current: Option<&str>) -> Result<(), String> {
        let run = match self {
            Self::Run(run) => Some(run),
            Self::Settings {
                run,
                mode,
                model,
                thinking,
                planner,
            } => {
                if run.is_some() && mode.is_some() {
                    return Err("An existing conversation keeps its mode; omit target.mode".into());
                }
                def.mode = mode;
                def.model = model;
                def.thinking_level = thinking;
                if let Some(planner) = planner {
                    def.planner_model = planner.model;
                    def.planner_thinking_level = planner.thinking;
                }
                run
            }
        };
        def.target_run_id = run.map(|id| resolve_run(&id, current)).transpose()?;
        Ok(())
    }
}

fn resolve_run(id: &str, current: Option<&str>) -> Result<String, String> {
    let id = if id == "current" {
        current
            .ok_or("No conversation was selected when drafting; use an explicit conversation ID")?
    } else {
        id
    };
    Uuid::parse_str(id).map_err(|_| "Expected a conversation ID or current")?;
    Ok(id.into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    name: Option<String>,
    project: Option<String>,
    on: Many<Selector>,
    #[serde(default)]
    reentrant: bool,
    listen: Option<Many<Listener>>,
    #[serde(rename = "restartDelayMs", default, deserialize_with = "present")]
    restart_delay_ms: Option<u64>,
    handler: Option<Program>,
    prompt: Option<Message>,
    #[serde(default, deserialize_with = "present")]
    target: Option<Target>,
}

/// Stored only in the validated receiver snapshot, never written back to hook.json.
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Plan {
    selectors: Vec<Selector>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reentrant: bool,
    pub listeners: Vec<Listener>,
    // Pending deliveries are bound to the serialized snapshot. Preserve its
    // original bytes for existing Hooks and explicitly selected defaults.
    #[serde(
        default = "default_restart_delay_ms",
        skip_serializing_if = "is_default_restart_delay"
    )]
    pub restart_delay_ms: u64,
    pub handler: Option<Program>,
    current: Option<String>,
}

impl Plan {
    // Only expose the number of equality tests, never payload keys or values.
    pub(super) fn event_scopes(
        &self,
    ) -> impl ExactSizeIterator<Item = (&str, &'static str, usize)> {
        self.selectors.iter().map(|selector| {
            let pattern = selector.pattern();
            let source = if pattern.starts_with(BUILTIN) {
                "internal"
            } else {
                "external"
            };
            let filters = match selector {
                Selector::Type(_) => 0,
                Selector::Filter { fields, .. } => fields.len(),
            };
            (pattern, source, filters)
        })
    }

    pub fn external(&self) -> bool {
        self.selectors
            .iter()
            .any(|s| !s.pattern().starts_with(BUILTIN))
    }
    pub fn accepts(&self, event: &HookEvent) -> bool {
        !event.kind.trim().is_empty() && self.selectors.iter().any(|s| s.accepts(event))
    }
}

pub(super) fn parse(bytes: &[u8], current: Option<&str>) -> Result<Definition, Problem> {
    let bytes = json_document(bytes);
    let value: Value = serde_json::from_slice(bytes).map_err(|e| {
        Problem::new(
            "invalid_json",
            "$",
            format!(
                "Invalid hook.json at line {}, column {}",
                e.line(),
                e.column()
            ),
            "Fix the JSON syntax and save a single object.",
        )
    })?;
    if !value.is_object() {
        return Err(Problem::new(
            "invalid_json",
            "$",
            "Expected an object",
            "Use one JSON object as the Hook definition.",
        ));
    }
    if value.get("on").is_none() {
        if value.get("compact").is_some() {
            return Err(Problem::new(
                "unknown_field",
                "$.compact",
                "Reserved field compact",
                "Use on, listen, handler, prompt and target directly at the top level.",
            ));
        }
        return Err(Problem::missing_on(
            !value["listen"].is_null(),
            !value["prompt"].is_null() || !value["handler"].is_null(),
        ));
    }
    // Keep the original parser (including duplicate-key rejection) authoritative.
    let manifest: Manifest =
        serde_json::from_slice(bytes).map_err(|e| explain::manifest(&value, e))?;
    let mut selectors = manifest.on.items();
    if selectors.is_empty() {
        return Err(explain::selector("$.on"));
    }
    let mut internal = false;
    for (i, rule) in selectors.iter_mut().enumerate() {
        let path = || explain::at(&value, "on", i);
        let pattern = rule.pattern();
        if pattern.trim().is_empty() {
            return Err(explain::selector(path()));
        }
        if let Some(kind) = pattern.strip_prefix(BUILTIN) {
            if !wake::matches(kind, internal::EVENT) {
                return Err(Problem::new("invalid_on", path(), "Unknown Pi event",
                    "Use pi:conversation.turn.ended for a settled turn. For other signals, use listen to observe the source and emit your own non-pi: event. See events.md and history.md."));
            }
            internal = true;
            if let Selector::Filter { fields, .. } = rule {
                if fields.get("runId").is_some_and(|v| v == "current") {
                    let run = resolve_run("current", current).map_err(|_| {
                        Problem::new(
                            "invalid_on",
                            format!("{}.runId", path()),
                            "No current conversation is bound",
                            "Use the intended source conversation ID for this filter.",
                        )
                    })?;
                    fields.insert("runId".into(), json!(run));
                }
                internal::validate_filters(fields).map_err(|_| Problem::new("invalid_on",path(),
                    "Invalid internal event filter","Use a nonempty runId and a status of completed, failed or stopped. For content conditions, inspect the source log in a handler or observe changes with listen. See events.md."))?;
            }
        }
    }
    let name = manifest
        .name
        .unwrap_or_else(|| selectors[0].pattern().to_owned());
    let plan = Plan {
        selectors,
        reentrant: manifest.reentrant,
        listeners: manifest.listen.map(Many::items).unwrap_or_default(),
        restart_delay_ms: manifest
            .restart_delay_ms
            .unwrap_or(DEFAULT_RESTART_DELAY_MS),
        handler: manifest.handler,
        current: current.map(str::to_owned),
    };
    if plan.reentrant && !internal {
        return Err(Problem::new("invalid_field", "$.reentrant", "No turn subscription",
            "Use reentrant only with pi:conversation.turn.ended. External events already allow repeated triggers."));
    }
    if manifest.restart_delay_ms.is_some() && plan.listeners.is_empty() {
        return Err(Problem::new(
            "invalid_restart_delay",
            "$.restartDelayMs",
            "No listener to restart",
            "Omit restartDelayMs unless listen defines at least one managed listener.",
        ));
    }
    if !(100..=86_400_000).contains(&plan.restart_delay_ms) {
        return Err(explain::restart_delay());
    }
    if !plan.listeners.is_empty() && !plan.external() {
        return Err(Problem::new(
            "invalid_on",
            "$.on",
            "listen needs an external event in on",
            "Match the type emitted by the listener. Only Pi-n can produce pi: events.",
        ));
    }
    for (i, listener) in plan.listeners.iter().enumerate() {
        listener
            .program()
            .validate()
            .map_err(|_| explain::listener(&value, i))?;
    }
    if let Some(handler) = &plan.handler {
        handler
            .validate()
            .map_err(|_| explain::program("$.handler", &value["handler"]))?;
    }
    if manifest.prompt.is_none() && plan.handler.is_none() {
        return Err(Problem::new("missing_action", "$","Supply prompt or handler",
            "Set handler for local processing, prompt for a default message, or both. A handler with no default prompt can finish without waking a conversation."));
    }
    let (dynamic_prompt, inputs) = match manifest.prompt {
        None => (None, inputs::Inputs::new()),
        Some(Message::Text(s)) => (Some(s), inputs::Inputs::new()),
        Some(Message::Template { text, inputs }) => (Some(text), inputs),
    };
    let mut def = Definition {
        name,
        project_path: manifest.project,
        // The existing SQLite partial index uses this tag to find subscribers.
        // For a mixed Hook the selectors, not the tag, also admit HTTP events.
        source: if internal {
            Source::Internal {}
        } else {
            Source::External {}
        },
        inputs,
        dynamic_prompt,
        mode: None,
        model: None,
        thinking_level: None,
        planner_model: None,
        planner_thinking_level: None,
        target_run_id: None,
        compact: plan,
    };
    if let Some(target) = manifest.target {
        target
            .apply(&mut def, current)
            .map_err(|reason| Problem::target(&reason))?;
    }
    def.validate().map_err(Problem::definition)?;
    Ok(def)
}

// Omitted fields inherit defaults. Explicit null must not silently select a
// default restart delay, wake or destination.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    #[serde(default)]
    finished: bool,
    #[serde(default, deserialize_with = "present")]
    wake: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    prompt: Option<String>,
    #[serde(default, deserialize_with = "present")]
    target: Option<Target>,
    data: Option<Value>,
}

pub(super) enum Decision {
    Done,
    Skip,
    Wake(prompt::Prompt),
}

pub(super) const INVALID_REPLY: &str =
    "Invalid handler response. Use one JSON object with optional wake and finished (booleans), prompt (string), target or data.";

/// Only a trusted local handler may make a routing decision. Its final message
/// is literal, not a new template; never interpret event data as instructions to
/// the receiver. No stdout means local work only unless a default prompt exists.
pub(super) fn handle(
    def: &mut Definition,
    id: &str,
    event: &HookEvent,
    context: &trigger_script::Context<'_>,
) -> Result<(Decision, bool), String> {
    let plan = &def.compact;
    let output = match plan.handler.as_ref().ok_or("Missing handler")? {
        Program::Script(path) => context.script_output(path)?,
        Program::Command { program, args } => {
            context.handler_command(program, args, Duration::from_secs(120))?
        }
    };
    let current = plan.current.clone();
    // A BOM without a reply is malformed, not permission to use the default prompt.
    let reply = if output.trim().is_empty() {
        b"{}".as_slice()
    } else {
        json_document(output.as_bytes())
    };
    if !reply.trim_ascii_start().starts_with(b"{") {
        return Err("Expected one handler JSON object or no stdout".into());
    }
    // Serde can quote a rejected value or field name from the handler's private output.
    let reply: Reply = serde_json::from_slice(reply).map_err(|_| INVALID_REPLY.to_owned())?;
    if reply.wake == Some(false) {
        return Ok((Decision::Skip, reply.finished));
    }
    if let Some(target) = reply.target {
        // A dynamic target replaces the complete static target, including model
        // overrides; otherwise an explicit Direct choice can inherit a Planner.
        def.mode = None;
        def.model = None;
        def.thinking_level = None;
        def.planner_model = None;
        def.planner_thinking_level = None;
        target.apply(def, current.as_deref())?;
    }
    if let Some(message) = reply.prompt {
        if message.trim().is_empty() {
            return Err("Empty handler prompt".into());
        }
        return Ok((
            Decision::Wake(prompt::Prompt::literal(message)),
            reply.finished,
        ));
    }
    if let Some(task) = def.prepare_wake(id, context.directory, event, reply.data.as_ref())? {
        return Ok((Decision::Wake(task), reply.finished));
    }
    if reply.wake == Some(true) {
        return Err("Handler requested wake without a prompt".into());
    }
    Ok((Decision::Done, reply.finished))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_compact_requires_current_manifest_with_or_without_bom() {
        let manifest = r#"{"on":"one","prompt":"确认"}"#;
        let original = parse(manifest.as_bytes(), None).unwrap();
        let windows = parse(format!("\u{feff}{manifest}\r\n").as_bytes(), None).unwrap();
        assert_eq!(json!(original), json!(windows));
        let retired = r#"{"name":"old","wakeEvent":"one","dynamicPrompt":"确认"}"#;
        assert!(parse(retired.as_bytes(), None).is_err());
        assert!(parse(format!("\u{feff}{retired}").as_bytes(), None).is_err());
    }

    #[test]
    fn ambient_compact_separates_subscriptions_and_freezes_current() {
        let id = Uuid::new_v4().to_string();
        let parse = |v: Value| super::parse(v.to_string().as_bytes(), Some(&id));
        let def = parse(json!({"on":["ci.*", {"event":"pi:conversation.turn.ended", "runId":"current", "status":"failed"}, {"event":"mail", "from":"team"}],
            "target":"current", "prompt":"{{event.type}}"})).unwrap();
        assert_eq!(def.target_run_id.as_deref(), Some(id.as_str()));
        assert!(def.accepts_external() && matches!(def.source, Source::Internal {}));
        let restored: Definition = serde_json::from_value(json!(def)).unwrap();
        let matches = |def: &Definition, kind: &str, payload: Value| {
            def.matches_event(
                &serde_json::from_value(json!({"id":"test","type":kind,"payload":payload}))
                    .unwrap(),
            )
        };
        assert!(matches(&restored, "ci.ok", json!({})));
        assert!(matches(&restored, "mail", json!({"from":"team"})));
        assert!(!matches(&restored, "mail", json!({"from":"other"})));
        assert!(matches(
            &restored,
            "pi:conversation.turn.ended",
            json!({"runId":id,"status":"failed"})
        ));
        assert!(!matches(
            &restored,
            "pi:conversation.turn.ended",
            json!({"runId":"elsewhere","status":"failed"})
        ));
        let external = parse(json!({"on":"*","prompt":"test"})).unwrap();
        let internal = parse(json!({"on":"pi:*","prompt":"test"})).unwrap();
        assert!(!matches(&external, "pi:conversation.turn.ended", json!({})));
        assert!(!internal.accepts_external());
        assert!(!matches(&internal, "conversation.turn.ended", json!({})));
        assert!(matches(&internal, "pi:conversation.turn.ended", json!({})));
        assert!(super::parse(br#"{"on":"x","target":"current","prompt":"x"}"#, None).is_err());
        for bad in [
            json!({"on":[],"prompt":"x"}),
            json!({"on":"pi:typo","prompt":"x"}),
            json!({"on":"*"}),
            json!({"on":"*","prompt":"x","target":"not-a-run"}),
            json!({"on":"*","prompt":"x","mode":"compile"}),
            json!({"on":"pi:*","listen":"a.js","handler":"b.js"}),
            json!({"on":"*","prompt":"{{data.x}}"}),
            json!({"on":{"event":"pi:*","status":"fine"},"prompt":"x"}),
            json!({"on":"pi:*","prompt":"{{payload.logPath}}"}),
            json!({"on":"x","target":{"run":"current","mode":"compile"},"prompt":"x"}),
        ] {
            assert!(parse(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn ambient_reconcile_null_target_never_defaults_to_a_new_direct() {
        for target in [Value::Null, json!({"run":null}), json!({"mode":null})] {
            let manifest = json!({"on":"job","prompt":"inspect","target":target});
            let error = parse(manifest.to_string().as_bytes(), None).err().expect("invalid target");
            assert_eq!(error.report("invalid")["path"], "$.target");
            let reply = json!({"prompt":"inspect","target":target});
            assert!(serde_json::from_value::<Reply>(reply.clone()).is_err(), "{reply}");
        }
    }

    #[test]
    fn ambient_listener_restart_delay_checks_inputs_and_preserves_snapshots() {
        let parse = |body: &Value| super::parse(&serde_json::to_vec(body).unwrap(), None);
        let mut body = json!({"on":"job","listen":["a.js",{"stdout":"b.js"}],"prompt":"go"});
        let original = parse(&body).unwrap();
        let snapshot = serde_json::to_string(&original).unwrap();
        assert!(!snapshot.contains("restart_delay_ms"));
        let restored: Definition = serde_json::from_str(&snapshot).unwrap();
        assert_eq!(restored.restart_delay_ms(), 2_000);
        body["restartDelayMs"] = json!(2_000);
        assert_eq!(
            serde_json::to_string(&parse(&body).unwrap()).unwrap(),
            snapshot
        );
        for ms in [100, 301, 86_400_000] {
            body["restartDelayMs"] = json!(ms);
            let parsed = parse(&body).unwrap();
            let restored: Definition = serde_json::from_value(json!(parsed)).unwrap();
            assert_eq!(restored.restart_delay_ms(), ms);
        }
        let invalid = |body: &Value| {
            let report = parse(body).err().unwrap().report("invalid");
            assert_eq!(report["code"], "invalid_restart_delay");
            assert_eq!(report["path"], "$.restartDelayMs");
            assert!(!report.to_string().contains("DO_NOT_ECHO"));
        };
        for ms in json!([0, 99, -1, 100.5, 86400001, "DO_NOT_ECHO", null, true])
            .as_array()
            .unwrap()
        {
            body["restartDelayMs"] = ms.clone();
            invalid(&body);
        }
        invalid(&json!({"on":"job","restartDelayMs":2000,"prompt":"go"}));
        invalid(&json!({"on":"job","listen":[],"restartDelayMs":300,"prompt":"go"}));
    }

    #[test]
    fn ambient_pipe_transport_is_explicit_and_preserves_existing_snapshots() {
        let listen = json!(["scripts/legacy.js", {"program":"node","args":["old.js"]},
            {"stdout":"scripts/events.py"}, {"stdout":{"program":"node","args":["events.js"]}}]);
        let body = json!({"on":["pi:*","*"],"listen":listen,"handler":"scripts/process.py"});
        let def = parse(body.to_string().as_bytes(), None).unwrap();
        let plan = def.compact;
        assert_eq!(json!(plan.listeners), listen);
        assert!(matches!(
            plan.listeners.as_slice(),
            [
                Listener::Http(_),
                Listener::Http(_),
                Listener::Pipe { .. },
                Listener::Pipe { .. }
            ]
        ));
        for bad in [
            json!({"stdout":""}),
            json!({"stdout":{"program":" "}}),
            json!({"stdout":"a.py","program":"b"}),
            json!({"stdout":["a.py"]}),
        ] {
            let body = json!({"on":"*","listen":bad,"prompt":"ok"});
            assert!(parse(body.to_string().as_bytes(), None).is_err(), "{bad}");
        }
    }

    #[test]
    fn ambient_compact_prompt_inputs_and_target_settings_survive_activation() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("guide"), "rules {{payload.ticket}}").unwrap();
        let manifest = json!({
            "on":"review.ready", "prompt":{"text":"{{payload.ticket}}: {{inputs.rules}}", "inputs":{"rules":{"file":"guide"}}},
            "target":{"mode":"compile", "model":"p/node", "thinking":"high", "planner":{"model":"p/plan", "thinking":"max"}}
        });
        let parsed = parse(manifest.to_string().as_bytes(), None).unwrap();
        let def: Definition = serde_json::from_value(json!(parsed)).unwrap();
        assert!(matches!(def.mode, Some(Mode::Compile)));
        assert_eq!(def.model.as_deref(), Some("p/node"));
        assert_eq!(def.thinking_level.as_deref(), Some("high"));
        assert_eq!(def.planner_model.as_deref(), Some("p/plan"));
        assert_eq!(def.planner_thinking_level.as_deref(), Some("max"));
        let body = r#"{"id":"a","type":"review.ready","payload":{"ticket":"42"}}"#;
        let event: HookEvent = serde_json::from_str(body).unwrap();
        let context = trigger_script::Context {
            project: dir.path().to_str().unwrap(),
            directory: dir.path(),
            event: body,
            source_log: None,
        };
        let prepare = || {
            def.wake_target(
                def.prepare_wake("h", dir.path(), &event, None)
                    .unwrap()
                    .unwrap(),
            )
        };
        let (run, task) = prepare();
        assert_ne!(run, prepare().0);
        assert_eq!(
            task.finish(inputs::resolver(&def.inputs, &context))
                .unwrap(),
            "42: rules {{payload.ticket}}"
        );
        let direct = parse(br#"{"on":"review.ready","prompt":"Review"}"#, None).unwrap();
        assert!(matches!(direct.mode.unwrap_or(Mode::Direct), Mode::Direct));
        assert!(direct.target_run_id.is_none());
    }

    #[test]
    fn ambient_compact_handler_controls_only_explicit_wakes_and_literal_messages() {
        let dir = tempfile::tempdir().unwrap();
        let run = Uuid::new_v4().to_string();
        let event: HookEvent =
            serde_json::from_value(json!({"id":"one","type":"ci","payload":{"result":"ok"}}))
                .unwrap();
        let body = json!(event).to_string();
        let context = trigger_script::Context {
            project: dir.path().to_str().unwrap(),
            directory: dir.path(),
            event: &body,
            source_log: None,
        };
        let decide = |reply: &str, template: Option<&str>| {
            let manifest = json!({"on":"ci", "target":{"mode":"compile","planner":{"model":"p/m"}}, "handler":{"program":"node","args":["-e",format!("process.stdout.write({})",json!(reply))]},"prompt":template});
            let mut def =
                parse(manifest.to_string().as_bytes(), Some(&run)).map_err(|e| e.summary())?;
            let (decision, finished) = handle(&mut def, "h", &event, &context)?;
            Ok::<_, String>((def, decision, finished))
        };
        assert!(matches!(decide("", None).unwrap().1, Decision::Done));
        assert!(matches!(
            decide(r#"{"finished":true}"#, None).unwrap(),
            (_, Decision::Done, true)
        ));
        assert!(matches!(
            decide(r#"{"finished":true,"wake":false}"#, Some("unused")).unwrap(),
            (_, Decision::Skip, true)
        ));
        let (_, Decision::Wake(default), false) = decide("", Some("default {{event.id}}")).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            default.finish(|_| unreachable!()).unwrap(),
            "default one"
        );
        assert!(decide("", Some("{{data}}")).is_err());
        assert!(decide("\u{feff}", Some("never send")).is_err());
        assert!(matches!(
            decide("\u{feff}{\"wake\":false}\r\n", Some("never send")).unwrap(),
            (_, Decision::Skip, false)
        ));
        assert!(matches!(
            decide(r#"{"wake":false}"#, Some("{{payload.missing}}"))
                .unwrap()
                .1,
            Decision::Skip
        ));
        let (_, Decision::Wake(t), false) = decide(
            r#"{"data":{"result":"{{event.id}}"}}"#,
            Some("{{data.result}} {{payload.result}}"),
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            t.finish(|_| unreachable!()).unwrap(),
            "{{event.id}} ok"
        );
        let (def, Decision::Wake(t), true) = decide(
            r#"{"target":"current","prompt":"literal {{payload.result}}","finished":true}"#,
            Some("default"),
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            t.finish(|_| unreachable!()).unwrap(),
            "literal {{payload.result}}"
        );
        assert_eq!(def.target_run_id, Some(run.clone()));
        assert!(def.mode.is_none() && def.model_changes().next().is_none());
        for bad in [
            "not JSON",
            "[]",
            r#"{"prompt":" "}"#,
            r#"{"wake":"false"}"#,
            r#"{"wake":null}"#,
            r#"{"finished":"true"}"#,
            r#"{"finished":null}"#,
            r#"{"target":null}"#,
            r#"{"promt":"typo"}"#,
        ] {
            assert!(decide(bad, Some("never deliver")).is_err(), "{bad}");
        }
    }
}
