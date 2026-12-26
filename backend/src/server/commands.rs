//! One registration per POST command. The handler and service selection live
//! alongside the exact policy exported to the browser, including sub-operations.
use super::*;
use crate::api_contract::{BranchEdit, ControlAction, ControlRequest, RequestPolicy};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

mod handlers;
mod storage_usage;
use handlers::*;

const WRITE: RequestPolicy = RequestPolicy {
    read: false,
    bounded: false,
    mutates_snapshot: false,
    durable_receipt: false,
};
const BOUNDED: RequestPolicy = RequestPolicy {
    bounded: true,
    ..WRITE
};
const READ: RequestPolicy = RequestPolicy {
    read: true,
    ..BOUNDED
};
const MUTATE: RequestPolicy = RequestPolicy {
    mutates_snapshot: true,
    ..WRITE
};
const SETTINGS: RequestPolicy = RequestPolicy {
    bounded: true,
    ..MUTATE
};
// Only a final queue receipt is replayable. Never cache a draining poll in
// api_transport; a retry with the same request ID must see newly committed output.
const WITHDRAWAL: RequestPolicy = RequestPolicy {
    durable_receipt: true,
    ..MUTATE
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Route {
    Primary,
    NewRun,
    Run,
    RunOrActive,
    RunOrLatest,
    RunOrNew,
    Control,
    Durable,
    DurableOrActive,
    SnapshotRead,
    SnapshotPoll,
}
use self::Route::*;

type JsonHandler = fn(Request<'_>) -> ApiResult<Value>;
type ImageHandler = fn(&Arc<Service>, &Value) -> ApiResult<(Vec<u8>, &'static str)>;

pub(super) enum Handler {
    Json(JsonHandler),
    Image(ImageHandler),
    PlanStream,
    TerminalStream,
}

/// Server-only retention for writes that need a transport receipt. The wire
/// policy separately determines whether admission is needed for this operation.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReceiptPolicy {
    Journal,
    // Keystrokes and terminal dimensions have no surviving consumer.
    MemoryOnly,
    // The deletion's own acknowledgement must survive its purge.
    Cleanup,
}

pub(crate) struct Command {
    pub(super) name: &'static str,
    pub(super) receipt: ReceiptPolicy,
    route: Route,
    default: RequestPolicy,
    operations: &'static [(&'static str, RequestPolicy)],
    pub(super) handler: Handler,
}

const fn command(
    name: &'static str,
    route: Route,
    default: RequestPolicy,
    handler: Handler,
) -> Command {
    Command {
        name,
        route,
        default,
        operations: &[],
        receipt: ReceiptPolicy::Journal,
        handler,
    }
}
const fn json(
    name: &'static str,
    route: Route,
    default: RequestPolicy,
    handler: JsonHandler,
) -> Command {
    command(name, route, default, Handler::Json(handler))
}

impl Command {
    const fn with_receipt(mut self, policy: ReceiptPolicy) -> Self {
        self.receipt = policy;
        self
    }

    const fn operations(mut self, operations: &'static [(&'static str, RequestPolicy)]) -> Self {
        self.operations = operations;
        self
    }

    pub(crate) fn policy(&self, body: &Value) -> RequestPolicy {
        body["operation"]
            .as_str()
            .and_then(|op| {
                self.operations
                    .iter()
                    .find(|(key, _)| *key == op)
                    .map(|(_, policy)| *policy)
            })
            .unwrap_or(self.default)
    }

    pub(super) fn needs_receipt(&self, body: &Value) -> bool {
        let policy = self.policy(body);
        !policy.read
            && !(policy.durable_receipt
                && body["requestId"]
                    .as_str()
                    .is_some_and(|id| Uuid::parse_str(id).is_ok()))
    }

    pub(super) fn service(&self, primary: &Arc<Service>, body: &Value) -> ApiResult<Arc<Service>> {
        let new_run = || service_for_run(primary, &Uuid::new_v4().to_string(), true);
        match self.route {
            Primary => return Ok(primary.clone()),
            NewRun => return new_run(),
            _ => {}
        }
        if self.route == Control {
            // Never use a selected Run to complete an incomplete target. Only
            // the old, unbound controls may select a service implicitly.
            if let Some(id) = body["runId"].as_str().filter(|id| !id.trim().is_empty()) {
                return service_for_run(primary, id, false);
            }
            let bound = ["runId", "draftSequence", "recoverySequence", "directStartIndex",
                "directStartSequence", "planningId", "executionId"];
            if bound.iter().any(|field| !body[*field].is_null()) {
                return Err(ApiError::invalid("Missing Run identity"));
            }
            return match ControlAction::deserialize(&body["action"]) {
                Ok(ControlAction::Stop | ControlAction::Cancel | ControlAction::StopPlanner) =>
                    active_planning_service(primary),
                Ok(ControlAction::Intervene) => latest_service(primary),
                _ => Err(ApiError::invalid("Missing Run identity")),
            };
        }
        if let Some(id) = body["runId"].as_str() {
            if id.is_empty() && matches!(self.route, RunOrActive | DurableOrActive) {
                return Ok(primary.clone());
            }
            // These handlers fence identity themselves and can use a durable
            // reader instead of opening a scheduler for a historical Run.
            if !id.is_empty()
                && (matches!(self.route, Durable | DurableOrActive)
                    || (self.route == SnapshotRead && body["detail"] == "metadata"))
            {
                return Ok(hot_child_service(primary, id)?.unwrap_or_else(|| primary.clone()));
            }
            return service_for_run(primary, id, false);
        }
        match self.route {
            RunOrNew => new_run(),
            RunOrLatest | SnapshotRead | SnapshotPoll => latest_service(primary),
            _ => Ok(primary.clone()),
        }
    }

    pub(super) fn cold_read(
        &self,
        primary: &Arc<Service>,
        body: &Value,
    ) -> ApiResult<Option<Value>> {
        match self.route {
            SnapshotRead | SnapshotPoll => {
                run_queries::cold_snapshot(primary, self.route == SnapshotPoll, body)
            }
            _ => Ok(None),
        }
    }

    pub(super) fn is_poll(&self) -> bool {
        self.route == SnapshotPoll
    }

    pub(super) fn dispatch(&self, service: &Arc<Service>, body: Value) -> ApiResult<Value> {
        self.dispatch_admitted(service, body, None)
    }

    pub(super) fn dispatch_admitted(
        &self, service: &Arc<Service>, body: Value, receipt: Option<&mut api_transport::ReceiptGuard>,
    ) -> ApiResult<Value> {
        let Handler::Json(handler) = self.handler else {
            return Err(ApiError::unknown_command());
        };
        if let Some(guard) = &receipt {
            guard.authorize(&receipt_owner(service)?, self.name)?;
        }
        handler(Request { service, body, receipt })
    }
}

pub(crate) fn lookup(name: &str) -> ApiResult<&'static Command> {
    COMMANDS
        .iter()
        .find(|command| command.name == name)
        .ok_or_else(ApiError::unknown_command)
}

pub(crate) fn policies() -> BTreeMap<&'static str, BTreeMap<&'static str, RequestPolicy>> {
    let mut policies = BTreeMap::new();
    for command in COMMANDS {
        let mut entries = BTreeMap::from([("", command.default)]);
        for &(operation, policy) in command.operations {
            assert!(
                entries.insert(operation, policy).is_none(),
                "duplicate operation: {operation}"
            );
        }
        assert!(
            policies.insert(command.name, entries).is_none(),
            "duplicate command: {}",
            command.name
        );
    }
    policies
}

pub(super) struct Request<'a> {
    service: &'a Arc<Service>,
    body: Value,
    receipt: Option<&'a mut api_transport::ReceiptGuard>,
}

impl Request<'_> {
    fn arg<T: serde::de::DeserializeOwned>(&self, key: &str) -> ApiResult<T> {
        Ok(argument(&self.body, key)?)
    }
    fn mutate(self, apply: impl FnOnce(RunCommand<'_>, Value) -> ApiResult<Snapshot>) -> ApiResult<Value> {
        let metadata = self.metadata();
        let compact = self.compact();
        let state = apply(RunCommand::new(self.service, self.receipt), self.body)?;
        // A projection failure cannot retroactively reject the command.
        project_snapshot(state, metadata, compact)
            .map_err(|error| ApiError::new(ErrorCode::OperationOutcomeUnknown, error.message))
    }

    fn branch_edit(&self) -> ApiResult<BranchEdit> {
        BranchEdit::deserialize(&self.body).map_err(|error| ApiError::invalid(error.to_string()))
    }
    fn metadata(&self) -> bool {
        self.body["detail"] == "metadata"
    }
    fn compact(&self) -> bool {
        self.body["compact"] == true
    }

    // Project once, after the mutation, rather than dispatching separately for
    // metadata and full snapshots. Never strip output from durable state.
    fn snapshot(&self, state: Snapshot) -> ApiResult<Value> {
        project_snapshot(state, self.metadata(), self.compact())
    }
}

fn project_snapshot(state: Snapshot, metadata: bool, strip_output: bool) -> ApiResult<Value> {
    if metadata {
        return snapshot_metadata(&state).map_err(ApiError::internal);
    }
    let mut result = value(state)?;
    if strip_output {
        compact(&mut result);
    }
    Ok(result)
}

fn value(result: impl Serialize) -> ApiResult<Value> {
    serde_json::to_value(result).map_err(ApiError::internal)
}

fn compact(snapshot: &mut Value) {
    if let Some(events) = snapshot.get_mut("events").and_then(Value::as_array_mut) {
        events.retain(|event| event["type"] != "output");
    }
}

static COMMANDS: &[Command] = &[
    // The response header carries the registry epoch. No Run lookup or
    // workspace hydration is needed to recover a transport identity.
    json("operation_epoch", Primary, READ, |_| Ok(Value::Null)),
    json("operation_status", Primary, READ, |r| {
        Ok(receipt_owner(r.service)?.status(&r.arg::<String>("operationId")?))
    }),
    json("bootstrap", Primary, READ, |r| {
        let mut result = value(bootstrap(r.service, r.metadata()).map_err(ApiError::internal)?)?;
        if r.compact() {
            compact(&mut result["snapshot"]);
        }
        Ok(result)
    }),
    json(
        "conversation_revisions",
        Primary,
        READ,
        conversation_revisions,
    ),
    json("snapshot", SnapshotRead, READ, read_snapshot),
    json("snapshot_if_changed", SnapshotPoll, READ, poll_snapshot),
    json("history", Primary, READ, read_history),
    json("load_run", RunOrLatest, MUTATE, |r| {
        r.snapshot(load_run(r.arg("runId")?, r.service)?)
    }),
    json("compile_graph", Primary, READ, |r| {
        value(
            compile_graph(r.arg("graph")?)
                .map_err(|errors| ApiError::invalid(serde_json::json!(errors).to_string()))?,
        )
    }),
    json("save_graph", RunOrNew, MUTATE, |r| {
        let draft = match (r.arg("runId")?, r.arg("draftSequence")?) {
            (Some(id), Some(sequence)) => Some((id, sequence)),
            (None, None) => None,
            _ => return Err(ApiError::conflict("Reload the graph before saving this draft")),
        };
        let goal = r.arg("originalGoal")?;
        let graph = r.arg("graph")?;
        let config = r.arg("config")?;
        r.mutate(|command, _| command.save_graph(goal, graph, config, draft))
    }),
    json("update_unstarted_node_task", Run, MUTATE, |r| {
        let edit = BranchEdit {
            run_id: r.arg("runId")?,
            branch_sequence: r.arg("branchSequence")?,
            old_text: r.arg("oldTask")?,
            instruction: r.arg("task")?,
            version_index: None,
        };
        let target = EditTarget::Unstarted { node: r.arg("node")? };
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("add_manual_node", Run, MUTATE, |r| {
        let run = r.arg("runId")?;
        let request = r.arg("request")?;
        r.mutate(|command, _| command.add_manual_node(run, request))
    }),
    json("save_config", Run, SETTINGS, |r| {
        value(save_settings_projection(
            r.arg("config")?,
            r.arg("hideCompileMode")?,
            r.arg("runId")?,
            r.service,
            r.metadata(),
        )?)
    }),
    json("control", Control, MUTATE, |r| {
        r.mutate(|command, body| {
            let request: ControlRequest = serde_json::from_value(body)
                .map_err(|e| ApiError::invalid(e.to_string()))?;
            command.control(request)
        })
    }),
    json("edit_planner", Run, MUTATE, |r| {
        let images: Option<Vec<ImageAttachment>> = r.arg("images")?;
        if r.arg::<Option<bool>>("hasImages")? == Some(true) && images.as_ref().is_none_or(Vec::is_empty) {
            return Err(ApiError::invalid("Planner replacement requires the original images"));
        }
        let target = EditTarget::Planner {
            request_id: r.arg::<Option<String>>("requestId")?.unwrap_or_else(|| Uuid::new_v4().to_string()),
            images,
            selector: crate::session_branch::OutputUserTurn::planner_at(
                r.arg("messageTimestamp")?,
                r.arg("plannerSteerId")?,
                r.arg("planningId")?,
                r.arg("userTurnOffset")?,
            ).map_err(ApiError::invalid)?,
        };
        let edit = r.branch_edit()?;
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("edit_node", Run, MUTATE, |r| {
        let target = EditTarget::Node {
            node: r.arg("node")?,
            execution_id: r.arg("executionId")?,
            images: r.arg("images")?,
            user_turn_offset: r.arg("userTurnOffset")?,
        };
        let edit = r.branch_edit()?;
        r.mutate(|command, _| command.edit(edit, target))
    }),
    json("reset_workspace", Primary, MUTATE, |r| {
        r.snapshot(reset_workspace(r.service)?)
    }),
    json("clear_history", Primary, MUTATE, |r| {
        value(clear_history(r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("branch_conversation", Run, MUTATE, |r| {
        let run = r.arg("runId")?;
        let checkpoint = r.arg("checkpoint")?;
        let mode = r.arg("mode")?;
        r.mutate(|command, _| command.fork(run, checkpoint, mode))
    }),
    json("delete_run", Run, MUTATE, |r| {
        value(delete_run(r.arg("runId")?, r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("delete_workspace", Primary, MUTATE, |r| {
        value(delete_workspace(r.arg("repository")?, r.service)?)
    }).with_receipt(ReceiptPolicy::Cleanup),
    json("plan_goal", NewRun, MUTATE, |r| {
        r.snapshot(plan_opening(&r.body, r.service)?)
    }),
    command("plan_goal_stream", NewRun, MUTATE, Handler::PlanStream),
    json("get_planning_snapshot", Primary, READ, planning_snapshot),
    json("get_planning_output", Primary, READ, planning_output),
    json("get_planning", Primary, READ, |r| {
        value(get_planning(r.arg("planningId")?, r.service)?)
    }),
    json("list_plannings", Primary, READ, |r| {
        let repository = r.arg("repository")?;
        if r.arg::<Option<bool>>("activeOnly")? == Some(true) {
            value(active_plannings(r.service, repository)?)
        } else {
            value(list_plannings(r.service, repository)?)
        }
    }),
    json("search_conversations", Primary, READ, |r| {
        value(search::search_conversations(&r.body, r.service)?)
    }),
    json("get_execution_output", Durable, READ, |r| {
        get_execution_output(&r.body, r.service)
    }),
    json("get_merger_prompt", Run, READ, |r| {
        get_merger_prompt(&r.body, r.service)
    }),
    json("composer_models", Run, SETTINGS, |r| {
        composer::models(&r.body, r.service)
    }),
    json("composer_rename", Run, SETTINGS, |r| {
        composer::rename_command(&r.body, RunCommand::new(r.service, r.receipt))
    }),
    json("composer_command", Run, WRITE, |r| {
        composer::command(&r.body, r.service)
    })
    .operations(&[
        ("catalog", READ),
        ("poll", READ),
        ("withdraw", WITHDRAWAL),
        ("recover_withdrawal", WITHDRAWAL),
        ("recover_stopped", WITHDRAWAL),
        ("send_queued", MUTATE),
    ]),
    json("provider_auth", Primary, BOUNDED, provider_auth).operations(&[
        ("a2a_settings", READ),
        ("acp_settings", READ),
        ("catalog", READ),
        ("codex_usage", READ),
        ("claude_usage", READ),
        ("poll", READ),
        ("model_visibility", READ),
    ]),
    json("pi_extensions", Primary, BOUNDED, extensions).operations(&[
        ("catalog", READ),
        ("mcp_catalog", READ),
        ("fast_status", READ),
        ("web_search_settings", READ),
    ]),
    json("extension_command", Primary, WRITE, extension_command).operations(&[("catalog", READ)]),
    json("ambient_hook_draft", Primary, BOUNDED, |r| {
        Ok(ambient_hooks::draft(&r.body, r.service)?)
    }),
    json("ambient_hook_delete", Primary, BOUNDED, |r| {
        Ok(ambient_hooks::artifacts::delete(&r.body, r.service)?)
    }),
    json("ambient_hook_pause", Primary, BOUNDED, |r| {
        Ok(ambient_hooks::artifacts::set_paused(&r.body, r.service)?)
    }),
    json("ambient_hook_runs", Primary, READ, |r| {
        Ok(ambient_hooks::runs(&r.body, r.service)?)
    }),
    json("ambient_hook_list", Primary, READ, |r| {
        Ok(ambient_hooks::artifacts::project_list(&r.body, r.service)?)
    }),
    json("ambient_hook_artifacts", Primary, READ, |r| {
        Ok(ambient_hooks::artifacts::list(&r.body, r.service)?)
    }),
    json("detect_repository", Primary, READ, |r| {
        value(detect_repository(r.arg("path")?)?)
    }),
    json("pick_repository", Primary, WRITE, |_| {
        value(crate::workspace::pick_repository()?)
    }),
    json("repository_status", Primary, READ, read_repository_status),
    json("sync_workspace_branch", Primary, WRITE, |r| {
        value(branch_status::sync(
            r.arg("repository")?,
            r.arg("branch")?,
            r.arg("upstream")?,
            r.arg("operation")?,
        )?)
    }),
    json("list_files", Primary, READ, |r| {
        value(list_files(r.service, r.arg("repository")?)?)
    }),
    json("list_skills", Primary, READ, |r| {
        value(list_skills(r.service, r.arg("repository")?)?)
    }),
    json("get_local_file_changes", Primary, READ, |r| {
        value(crate::file_changes::local::changes(r.arg("repository")?, r.arg("limit")?)?)
    }),
    json("get_local_file_diff", Primary, READ, |r| {
        value(local_change(&r.body)?.diff()?)
    }),
    command(
        "get_local_file_image",
        Primary,
        READ,
        Handler::Image(workspace_images::get_local_file_image),
    ),
    json("open_local_file", Primary, BOUNDED, |r| {
        launch_file(&local_change(&r.body)?.open_target()?)
    }),
    json("get_file_changes", DurableOrActive, READ, |r| {
        get_file_changes(&r.body, r.service)
    }),
    json("get_file_diff", DurableOrActive, READ, |r| {
        get_file_diff(&r.body, r.service)
    }),
    json("get_workspace_file_preview", Run, READ, |r| {
        get_workspace_file_preview(&r.body, r.service)
    }),
    json("open_workspace_file", RunOrActive, BOUNDED, |r| {
        open_workspace_file(&r.body, r.service)
    }),
    command(
        "get_workspace_image",
        Run,
        READ,
        Handler::Image(workspace_images::get_workspace_image),
    ),
    command(
        "get_attachment_image",
        RunOrActive,
        READ,
        Handler::Image(workspace_images::get_attachment_image),
    ),
    json("write_workspace_attachment", Run, WRITE, |r| {
        write_workspace_attachment(r.service, r.body)
    }),
    json("delete_workspace_attachment", Run, WRITE, |r| {
        delete_workspace_attachment(r.service, r.body)
    }),
    json("environment_capabilities", Primary, READ, |_| {
        value(crate::environment::capabilities())
    }),
    json("storage_usage", Primary, READ, |r| {
        let root = service_data_root(r.service).map_err(ApiError::internal)?;
        value(storage_usage::measure(&root))
    }),
    json("host_preflight", Primary, READ, |_| {
        value(crate::native::host_preflight())
    }),
    json("result_descriptor", Run, READ, |r| {
        // Descriptor availability is determined solely by the Run's publication state.
        value(
            r.service
                .runtime
                .lock()?
                .result_descriptor()
                .map_err(ApiError::conflict)?,
        )
    }),
    json("launch_result", Run, WRITE, launch_result),
    json("cancel_result", Primary, WRITE, cancel_result),
    json("get_cleanup_status", Primary, READ, |r| {
        value(
            r.service
                .runtime
                .lock()?
                .store
                .pending_cleanups()
                .map_err(ApiError::internal)?,
        )
    }),
    json("get_resident_processes", Primary, READ, |_| {
        value(resident::get_resident_processes())
    }),
    json("release_resident_processes", Primary, BOUNDED, |r| {
        value(resident::release_resident_processes(&r.body)?)
    }),
    json("terminal_create", Primary, WRITE, |r| {
        terminal::create(&r.body)
    }),
    json("terminal_read", Primary, READ, |r| terminal::read(&r.body)),
    command(
        "terminal_stream",
        Primary,
        RequestPolicy { bounded: false, ..READ },
        Handler::TerminalStream,
    ),
    json("terminal_write", Primary, WRITE, |r| {
        terminal::write(&r.body)
    }).with_receipt(ReceiptPolicy::MemoryOnly),
    json("terminal_resize", Primary, WRITE, |r| {
        terminal::resize(&r.body)
    }).with_receipt(ReceiptPolicy::MemoryOnly),
    json("terminal_kill", Primary, WRITE, |r| terminal::kill(&r.body)),
];
