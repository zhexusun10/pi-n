//! Closed top-level request grammar. Required fields precede the semicolon,
//! optional fields follow it. Domain DTOs and locked owner checks further
//! constrain these inputs; neither can reinterpret an unknown selector.
use super::*;
use serde_json::json;

#[derive(Clone, Copy, Serialize)]
enum Kind {
    Text, Id, Node, Uuid, WorkbenchId, LeaseIds, NullableText, Bool, Uint, Cursor, Object, Array, Strings, Actors,
    Version, Mode, Compile, Behavior, HistoryView, Projection, ReleaseScope, Settings,
}

// A settings replacement is a user decision. Defaults for stored preferences
// and new Run construction cannot fill in missing choices on this endpoint.
const SETTINGS_REQUIRED: &[(&str, Kind)] = &[
    ("repository", Kind::Text),
    ("model", Kind::Text),
    ("thinkingLevel", Kind::Text),
    ("maxParallel", Kind::Uint),
    ("maxFeedback", Kind::Uint),
    ("autoApprove", Kind::Bool),
];

pub(super) fn settings_required() -> Value {
    json!(SETTINGS_REQUIRED.iter().copied().collect::<BTreeMap<_, _>>())
}

pub(in crate::server) fn canonical_uuid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
}

pub(in crate::server) fn workbench_id(id: &str) -> bool {
    id.strip_prefix("home:").is_some_and(canonical_uuid)
}

// Graph IDs are literal. Only the empty string is not a node name.
pub(in crate::server) fn node_name(value: &Value) -> Option<&str> {
    value.as_str().filter(|name| !name.is_empty())
}

impl Kind {
    fn accepts(self, value: &Value) -> bool {
        use Kind::*;
        match self {
            Text => value.is_string(),
            Id => value.as_str().is_some_and(|s| !s.trim().is_empty()),
            Node => node_name(value).is_some(),
            Uuid => value.as_str().is_some_and(canonical_uuid),
            WorkbenchId => value.as_str().is_some_and(workbench_id),
            LeaseIds => value.as_array().is_some_and(|ids| (1..=256).contains(&ids.len())
                && ids.iter().all(|id| Uuid.accepts(id))),
            NullableText => value.is_null() || value.is_string(),
            Bool => value.is_boolean(),
            Uint | Cursor => value.as_u64().is_some_and(|n|
                n <= 9_007_199_254_740_991 && (n != 0 || matches!(self, Uint))),
            Object => value.is_object(),
            Settings => SETTINGS_REQUIRED.iter().all(|(field, kind)| kind.accepts(&value[*field])),
            Array => value.is_array(),
            Actors => value.as_array().is_some_and(|items| items.iter().all(|item|
                <crate::model::Actor as serde::Deserialize>::deserialize(item).is_ok_and(|actor| actor.valid()))),
            Strings => value.as_array().is_some_and(|items| items.iter().all(Value::is_string)),
            Version => value == 1,
            Compile => value == "graph",
            Mode => matches!(value.as_str(), Some("serial" | "graph")),
            Behavior => matches!(value.as_str(), Some("steer" | "followUp")),
            HistoryView => matches!(value.as_str(), Some("sidebar" | "pi-session")),
            Projection => matches!(value.as_str(), Some("summary" | "cards")),
            ReleaseScope => matches!(value.as_str(), Some("agents" | "services" | "all")),
        }
    }

    fn typescript(self) -> &'static str {
        use Kind::*;
        match self {
            Text | Id | Node | Uuid | WorkbenchId => "string",
            NullableText => "string | null",
            Bool => "boolean",
            Uint | Cursor => "number",
            Object => "object",
            Settings => "Config",
            Array => "readonly unknown[]",
            Actors => "Actor[]",
            Strings | LeaseIds => "string[]",
            Version => "1",
            Compile => "'graph'",
            Mode => "'serial' | 'graph'",
            Behavior => "StreamingBehavior",
            HistoryView => "'sidebar' | 'pi-session'",
            Projection => "'summary' | 'cards'",
            ReleaseScope => "ResidentReleaseScope",
        }
    }
}

#[derive(Serialize)]
struct Field {
    name: &'static str,
    kind: Kind,
    required: bool,
}

macro_rules! inputs {
    ($($input:ident { $($required:ident : $ty:ident),* ; $($optional:ident : $opt:ident),* })*) => {
        #[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
        pub(in crate::server) enum Input {
            RequiresOperation, $($input,)*
        }
        impl Input {
            const ALL: &'static [Input] = &[$(Input::$input,)*];
            fn fields(self) -> &'static [Field] {
                match self {
                    Self::RequiresOperation => &[],
                    $(Self::$input => &[
                        $(Field { name: stringify!($required), kind: Kind::$ty, required: true },)*
                        $(Field { name: stringify!($optional), kind: Kind::$opt, required: false },)*
                    ],)*
                }
            }
        }
    };
}

inputs! {
    Empty { ; }
    Receipt { operationId: Id; }
    RunIds { runIds: Strings; }
    RunTarget { runId: Id; }
    SnapshotQuery { ; runId: Id, withVersion: Bool }
    SnapshotPollRequest { ; runId: Id, version: NullableText, delta: Bool }
    History { runId: Id; view: HistoryView }
    CompileGraph { graph: Object; }
    SaveGraph { graph: Object, config: Object; runId: Id, draftSequence: Cursor, originalGoal: Text }
    UpdateTask { runId: Id, node: Node, oldTask: Text, task: Text, branchSequence: Cursor; }
    PreviewNode { runId: Id, eventCursor: Cursor, request: Object; }
    AddNode { runId: Id, request: Object; }
    SaveConfig { config: Settings; runId: Id, hideCompileMode: Bool }
    ControlRequest { runId: Id, action: Id; node: Node, executionId: Id, planningId: Id,
        draftSequence: Cursor, recoverySequence: Cursor, branchSequence: Cursor, directStartIndex: Uint, directStartSequence: Uint,
        instruction: Text, images: Array, literalSlash: Bool, requestId: Uuid, streamingBehavior: Behavior, commandInstance: Id }
    PlannerEdit { runId: Id, branchSequence: Cursor, oldText: Text, instruction: Text;
        requestId: Uuid, images: Array, messageTimestamp: Uint, plannerSteerId: Id, hasImages: Bool,
        planningId: Id, userTurnOffset: Uint }
    NodeEdit { runId: Id, branchSequence: Cursor, node: Node, oldText: Text, instruction: Text;
        executionId: Id, pendingSequence: Cursor, images: Array, userTurnOffset: Uint }
    Fork { runId: Id; checkpoint: Object, mode: Mode }
    DirectRequest { goal: Text, config: Object; images: Array, literalSlash: Bool,
        workbenchSessionId: WorkbenchId, sessionBinding: Uuid, openingTicket: Uuid }
    PlannerRequest { goal: Text, config: Object; mode: Compile, images: Array, literalSlash: Bool,
        revisionRunId: Id, continuePlanningId: Id, editSequence: Cursor,
        workbenchSessionId: WorkbenchId, sessionBinding: Uuid, openingTicket: Uuid,
        commandInstance: Id, requestId: Uuid }
    PlanOpening { goal: Text, config: Object; mode: Compile, images: Array, literalSlash: Bool }
    PlanningId { planningId: Id; }
    PlanningSnapshot { planningId: Id, repository: Text; }
    Plannings { ; repository: Text, activeOnly: Bool }
    PlanningLog { planningId: Id, role: Text; offset: Uint, tail: Bool, before: Uint, limit: Uint, projection: Projection, ranges: Array }
    ExecutionId { runId: Id, executionId: Id; }
    ExecutionLog { runId: Id, executionId: Id; offset: Uint, tail: Bool, before: Uint, limit: Uint,
        projection: Projection, ranges: Array, endOffset: Uint, full: Bool }
    Search { repository: Text, query: Text; role: Text, limit: Uint, warm: Bool }
    ModelSelection { runId: Id, role: Id, settings: Object; node: Node }
    Rename { runId: Id, title: Text; }
    QueueOwner { runId: Id; node: Node, executionId: Id, planningId: Id, instance: Id }
    QueueAction { runId: Id, requestId: Uuid; node: Node, executionId: Id, planningId: Id, instance: Id, queuedMessageId: Uuid }
    SendQueued { runId: Id, requestId: Uuid, queuedMessageId: Uuid; node: Node, executionId: Id, planningId: Id, instance: Id }
    StoppedQueue { runId: Id, node: Node, executionId: Id, requestId: Uuid; instance: Id }
    ComposerInvocation { runId: Id, instance: Id, commandId: Uuid, cursor: Uint; node: Node, executionId: Id, planningId: Id }
    ComposerExecute { runId: Id, instance: Id, commandId: Uuid, text: Text; node: Node, executionId: Id, planningId: Id }
    ComposerAnswer { runId: Id, instance: Id, commandId: Uuid, response: Object; node: Node, executionId: Id, planningId: Id }
    Provider { version: Version; }
    RadiusConfig { version: Version, enabled: Bool; }
    A2aConfig { version: Version, enabled: Bool; }
    AcpConfig { version: Version, change: Object; }
    ProviderCatalog { version: Version; refresh: Bool }
    Usage { version: Version; cacheFirst: Bool, maxAgeMs: Uint }
    Visibility { version: Version, changes: Array; reset: Bool, cacheChanges: Array }
    Login { version: Version, provider: Id, method: Id; }
    LoginId { version: Version, id: Id; }
    LoginAnswer { version: Version, id: Id, promptId: Id, value: Text; }
    Logout { version: Version, provider: Id; }
    ExtensionSelection { version: Version, id: Id, enabled: Bool; keenablePublic: Bool, fastScope: Text, codeMode: Text }
    McpCatalog { version: Version, repository: Text; }
    FastStatus { version: Version; runId: Id, sessionId: Id, workbenchSessionId: WorkbenchId, sessionBinding: Uuid }
    SearchSettings { version: Version, change: Object; }
    WorkbenchOpen { leaseId: Uuid; repository: Text }
    WorkbenchAbandon { leaseIds: LeaseIds; }
    WorkbenchSession { workbenchSessionId: WorkbenchId, sessionBinding: Uuid; repository: Text }
    WorkbenchPreparation { workbenchSessionId: WorkbenchId, sessionBinding: Uuid, mode: Mode;
        repository: Text, model: Text, thinkingLevel: Text }
    WorkbenchSelection { workbenchSessionId: WorkbenchId, sessionBinding: Uuid, mode: Mode;
        repository: Text, model: Text, thinkingLevel: Text, refresh: Bool }
    ExtensionCatalog { ; repository: Text, model: Text, nodeScope: Bool, mode: Mode,
        sessionRunId: Id, sessionId: Id, sessionNode: Node, workbenchSessionId: WorkbenchId, sessionBinding: Uuid }
    ExtensionInvocation { instance: Id, commandId: Id; repository: Text, sessionRunId: Id, sessionId: Id, sessionBinding: Uuid }
    ExtensionAnswer { instance: Id, commandId: Id, response: Object; repository: Text, sessionRunId: Id, sessionId: Id, sessionBinding: Uuid }
    ExtensionExecute { instance: Id, commandId: Id, text: Text; repository: Text, model: Text, sessionBinding: Uuid,
        nodeScope: Bool, mode: Mode, fastRunId: Id, timeoutRunId: Id, timeoutNodeSessionId: Id, sessionRunId: Id, sessionId: Id }
    HomeDisplay { workbenchSessionId: WorkbenchId; repository: Text, version: Id }
    RunSession { runId: Id; sessionId: Id, version: Id }
    SessionResponse { key: Uuid, response: Object; }
    EditorInput { key: Uuid, request: Object; }
    TuiInput { key: Uuid; focus: Uuid, data: Text, cols: Uint, rows: Uint }
    TuiStream { keys: Strings; }
    OpeningListener { mode: Mode; repository: Text, workbenchSessionId: WorkbenchId, sessionBinding: Uuid, sessionRunId: Id, sessionId: Id }
    HookDraft { repository: Text; sourceRunId: Id, modelCatalog: Bool, language: Text }
    Hook { repository: Text, hookId: Id; }
    HookPause { repository: Text, hookId: Id, paused: Bool; }
    HookArtifacts { repository: Text, hookIds: Strings; }
    WorkspaceTarget { repository: Text; }
    DetectRepository { ; path: NullableText }
    BrowseFolders { ; path: Text, after: Text }
    RepositoryStatus { repository: Text; includeBranch: Bool, includeLocalChangeCount: Bool }
    BranchSync { repository: Text, branch: Text, upstream: Text; }
    OptionalRepository { ; repository: Text }
    LocalChanges { repository: Text; limit: Uint }
    LocalFile { repository: Text, path: Text, staged: Bool; oldPath: Text }
    FileChanges { runId: Id; executionId: Id, executionIds: Strings, offset: Uint, limit: Uint }
    FileDiff { runId: Id, path: Text; oldPath: Text, status: Text, executionIds: Strings, owners: Actors }
    WorkspaceFile { runId: Id, path: Text; executionId: Id }
    OpenFile { runId: Id, path: Text; executionIds: Strings, owners: Actors }
    AttachmentImage { ; runId: Id, readImageId: Id, path: Text }
    WriteAttachment { filename: Text, content: Text; repository: Text, runId: Id, node: Node, mergerId: Id, attachmentId: Uuid }
    DeleteAttachment { filename: Text; repository: Text, runId: Id, node: Node, mergerId: Id }
    LaunchResult { runId: Id, args: Strings; entryId: Id }
    ReleaseResidents { ; runId: Id, scope: ReleaseScope }
    CreateTerminal { workspacePath: Text; cols: Uint, rows: Uint }
    ReadTerminal { sessionId: Id; cursor: Uint }
    TerminalStream { sessions: Array; }
    TerminalId { sessionId: Id; }
    TerminalInput { sessionId: Id, data: Text; }
    TerminalSize { sessionId: Id, cols: Uint, rows: Uint; }
}

impl Input {
    // A malformed workbench or resident address must never fall through to
    // a standalone command worker. Field kinds have already been validated.
    fn validate_extension_owner(self, body: &Value) -> Result<(), String> {
        let has = |name: &str| body.get(name).is_some();
        let instance = body["instance"].as_str();
        let home = has("workbenchSessionId") || instance.is_some_and(|id| id.starts_with("home:"));
        if home || has("sessionBinding") {
            // Catalog and listener address a selection. Subsequent calls
            // echo the returned command instance and the same binding.
            let bound = home && has("sessionBinding") && instance.is_none_or(workbench_id);
            let needs_mode = matches!(self, Self::ExtensionCatalog | Self::ExtensionExecute);
            let other = ["sessionRunId", "sessionId", "sessionNode", "model", "nodeScope",
                "fastRunId", "timeoutRunId", "timeoutNodeSessionId"];
            if !bound || (needs_mode && !has("mode")) || other.into_iter().any(has) {
                return Err("Expected one bound workbench command owner".into());
            }
        } else if has("sessionRunId") {
            if !has("repository") || instance.is_some_and(|id| !id.starts_with("resident:"))
                || (self == Self::OpeningListener && body["mode"] == "serial" && !has("sessionId"))
            {
                return Err("Expected one saved Pi command owner".into());
            }
        } else if self == Self::OpeningListener || has("sessionId") || has("sessionNode")
            || instance.is_some_and(|id| id.starts_with("resident:"))
        {
            return Err("Missing saved Pi command owner".into());
        }
        Ok(())
    }

    pub(super) fn validate(self, body: &Value) -> Result<(), String> {
        let fields = self.fields();
        let object = body.as_object().ok_or("Expected an object request")?;
        for (name, value) in object {
            // The command resolver has already checked the operation.
            let valid = match name.as_str() {
                "operation" => true,
                "compact" => value.is_boolean(),
                "detail" => value == "metadata",
                _ => fields.iter().find(|f| f.name == name)
                    .is_some_and(|f| f.kind.accepts(value)),
            };
            if !valid {
                return Err(format!("Invalid or unexpected {name} for {self:?}"));
            }
        }
        if let Some(missing) = fields.iter().find(|f| f.required && !object.contains_key(f.name)) {
            return Err(format!("Missing {} for {self:?}", missing.name));
        }
        let has = |name| object.contains_key(name);
        use Input::*;
        match self {
            ControlRequest => crate::api_contract::validate_control_fields(body)?,
            DirectRequest if has("workbenchSessionId") != has("sessionBinding")
                || has("openingTicket") && !has("sessionBinding") =>
                return Err("Expected one bound Home for the Direct opening".into()),
            FastStatus if has("workbenchSessionId") != has("sessionBinding")
                || has("workbenchSessionId") && has("runId") || has("sessionId") && !has("runId") =>
                return Err("Missing or ambiguous Fast Mode owner".into()),
            ExtensionCatalog | ExtensionExecute | ExtensionInvocation | ExtensionAnswer | OpeningListener =>
                self.validate_extension_owner(body)?,
            SaveGraph if has("runId") != has("draftSequence") => return Err("Incomplete graph draft owner".into()),
            History if body["view"] == "sidebar" && body["detail"] != "metadata" =>
                return Err("Sidebar history requires metadata".into()),
            PlannerEdit if has("planningId") != has("userTurnOffset") =>
                return Err("Incomplete Planner edit source".into()),
            FileChanges if has("executionId") && has("executionIds") =>
                return Err("Specify executionId or executionIds, not both".into()),
            AttachmentImage if has("path") == has("readImageId") || has("readImageId") && !has("runId") =>
                return Err("Missing or ambiguous attachment image owner".into()),
            WriteAttachment | DeleteAttachment if has("node") || has("mergerId") => {
                if !has("runId") || has("node") && has("mergerId") {
                    return Err("An attachment target requires a Run and exactly one node or Merger".into());
                }
            }
            QueueOwner | QueueAction | SendQueued | ComposerInvocation | ComposerExecute | ComposerAnswer
                if !matches!((has("node"), has("executionId"), has("planningId")),
                    (true, true, false) | (false, false, true)) =>
                return Err("Missing or ambiguous command owner".into()),
            _ => {}
        }
        Ok(())
    }
}

pub(super) fn schemas() -> Value {
    let fields: BTreeMap<_, _> = Input::ALL.iter()
        .map(|input| (format!("{input:?}"), input.fields())).collect();
    json!(fields)
}

pub(in crate::server) fn typescript() -> String {
    let mut output = String::from("type InputFields = {\n");
    for input in Input::ALL {
        let fields = input.fields().iter().map(|f| {
            format!("{}{}: {}", f.name, if f.required { "" } else { "?" }, f.kind.typescript())
        }).collect::<Vec<_>>().join("; ");
        let ty = if fields.is_empty() { "Record<string, never>".into() } else { format!("{{ {fields} }}") };
        output.push_str(&format!("  {input:?}: {ty};\n"));
    }
    output.push_str("};");
    output
}
