//! Turn-scoped internal loopback RPC for Planner `edit_graph` / `read_graph`.
//!
//! Replaces the four split IPC channels (static `PI_N_UNREMOVABLE_NODES`,
//! `.impact-<hash>.json` file polling, per-call `--compile` subprocess spawn,
//! and post-tool disk re-read for `PlannerPreviewProgress`) with a single
//! authenticated in-memory RPC bound to one active Planner turn.
use super::*;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{atomic::AtomicU16, RwLock};

static BOUND_SERVER_PORT: AtomicU16 = AtomicU16::new(0);

pub(super) struct BoundPortGuard {
    port: u16,
}

impl BoundPortGuard {
    pub(super) fn set(port: u16) -> Self {
        BOUND_SERVER_PORT.store(port, Ordering::SeqCst);
        Self { port }
    }
}

impl Drop for BoundPortGuard {
    fn drop(&mut self) {
        let _ = BOUND_SERVER_PORT.compare_exchange(
            self.port,
            0,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }
}

pub(super) fn bound_server_port_value() -> Option<u16> {
    let port = BOUND_SERVER_PORT.load(Ordering::SeqCst);
    (port != 0).then_some(port)
}

pub(super) type GraphPreviewCallback = Arc<dyn Fn(&Graph) + Send + Sync>;

#[derive(Default)]
pub(super) struct PlannerRpcOptions {
    pub feedback_enabled: bool,
    pub isolated_workspaces_enabled: bool,
    pub background_review: bool,
}

struct ActivePlannerRpc {
    service: Arc<Service>,
    owner_run_id: String,
    revision_run_id: Option<String>,
    graph_path: PathBuf,
    options: PlannerRpcOptions,
    on_graph_preview: Option<GraphPreviewCallback>,
    handled_edit: Arc<AtomicBool>,
    mutation_lock: Arc<RwLock<()>>,
    closed: AtomicBool,
}

impl ActivePlannerRpc {
    // A request can outlive token lookup (e.g. while reading its body). Check
    // this turn's own lifetime under the gate, not just the reusable Run ID.
    fn check_open(&self) -> Result<(), (u16, String)> {
        if self.closed.load(Ordering::Acquire) {
            return Err((409, "Planner turn has ended".into()));
        }
        check_planning_cancelled(&self.owner_run_id).map_err(|error| (409, error))
    }
}

static PLANNER_RPC_SESSIONS: OnceLock<Mutex<HashMap<String, Arc<ActivePlannerRpc>>>> =
    OnceLock::new();

pub(super) struct PlannerRpcGuard {
    pub(super) mutation_lock: Arc<RwLock<()>>,
    token: String,
    url: String,
    handled_edit: Arc<AtomicBool>,
}

impl PlannerRpcGuard {
    pub(super) fn token(&self) -> &str {
        &self.token
    }

    pub(super) fn url(&self) -> &str {
        &self.url
    }

    pub(super) fn handled_edit(&self) -> bool {
        self.handled_edit.load(Ordering::SeqCst)
    }
}

impl Drop for PlannerRpcGuard {
    fn drop(&mut self) {
        let session = PLANNER_RPC_SESSIONS.get().and_then(|sessions| {
            sessions.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.token)
        });
        if let Some(session) = session {
            session.closed.store(true, Ordering::Release);
            // Drain admitted edits through preview publication before the turn
            // reads the final candidate. Never wait with the registry or Run locked.
            drop(session.mutation_lock.write().unwrap_or_else(|e| e.into_inner()));
        }
    }
}

pub(super) fn register_planner_rpc(
    port: u16,
    service: Arc<Service>,
    owner_run_id: String,
    revision_run_id: Option<String>,
    graph_path: PathBuf,
    options: PlannerRpcOptions,
    on_graph_preview: Option<GraphPreviewCallback>,
) -> Result<PlannerRpcGuard, String> {
    // 256 bits of CSPRNG entropy scoped strictly to this Planner turn.
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let handled_edit = Arc::new(AtomicBool::new(false));
    let mutation_lock = Arc::new(RwLock::new(()));
    let session = Arc::new(ActivePlannerRpc {
        service,
        owner_run_id,
        revision_run_id,
        graph_path,
        options,
        on_graph_preview,
        handled_edit: handled_edit.clone(),
        mutation_lock: mutation_lock.clone(),
        closed: AtomicBool::new(false),
    });
    PLANNER_RPC_SESSIONS
        .get_or_init(Default::default)
        .lock()
        .map_err(|error| error.to_string())?
        .insert(token.clone(), session);
    Ok(PlannerRpcGuard {
        mutation_lock,
        token,
        url: format!("http://127.0.0.1:{port}/internal/planner"),
        handled_edit,
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn lookup_planner_rpc(token: &str) -> Option<Arc<ActivePlannerRpc>> {
    let sessions = PLANNER_RPC_SESSIONS.get()?.lock().ok()?;
    let mut matched = None;
    for (candidate, session) in sessions.iter() {
        if constant_time_eq(candidate.as_bytes(), token.as_bytes()) {
            matched = Some(session.clone());
        }
    }
    matched
}

fn read_candidate_graph(graph_path: &std::path::Path) -> Result<Graph, String> {
    let raw = fs::read_to_string(graph_path).map_err(|error| {
        format!(
            "Cannot read the current planning candidate: {}.",
            error.kind()
        )
    })?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|_| "Cannot read the current planning candidate: invalid JSON.".to_string())?;
    let Some(obj) = value.as_object() else {
        return Err("Cannot read the current planning candidate: invalid Graph IR structure.".into());
    };
    let valid_nodes = obj
        .get("nodes")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|nodes| {
            nodes.iter().all(|node| {
                node.as_object().is_some_and(|item| {
                    item.keys().all(|key| matches!(key.as_str(), "id" | "task" | "isolatedWorkspace"))
                        && item.get("isolatedWorkspace").is_none_or(serde_json::Value::is_boolean)
                        && item.get("id").is_some_and(serde_json::Value::is_string)
                        && item.get("task").is_some_and(serde_json::Value::is_string)
                })
            })
        });
    let valid_edges = obj
        .get("edges")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|edges| {
            edges.iter().all(|edge| {
                edge.as_object().is_some_and(|item| {
                    item.keys()
                        .all(|key| key == "from" || key == "to" || key == "feedback")
                        && item.get("from").is_some_and(serde_json::Value::is_string)
                        && item.get("to").is_some_and(serde_json::Value::is_string)
                        && item
                            .get("feedback")
                            .is_some_and(serde_json::Value::is_boolean)
                })
            })
        });
    if !valid_nodes || !valid_edges {
        return Err("Cannot read the current planning candidate: invalid Graph IR structure.".into());
    }
    serde_json::from_value(value).map_err(|_| {
        "Cannot read the current planning candidate: invalid Graph IR structure.".to_string()
    })
}

fn write_candidate_graph_atomic(graph_path: &std::path::Path, graph: &Graph) -> Result<(), String> {
    let bytes = serde_json::to_vec(graph).map_err(|error| error.to_string())?;
    let mut temp_os = graph_path.as_os_str().to_os_string();
    temp_os.push(format!(".{}.tmp", Uuid::new_v4()));
    let temp_path = PathBuf::from(temp_os);
    let write_res = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(&bytes)?;
        file.flush()?;
        drop(file);
        crate::path_identity::replace_file(&temp_path, graph_path)?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "Cannot save the planning candidate: {}.",
            error
        ));
    }
    Ok(())
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadGraphRequest {
    node_id: Option<String>,
}

fn execute_read_graph(
    session: &ActivePlannerRpc,
    request: ReadGraphRequest,
) -> Result<serde_json::Value, (u16, String)> {
    let _guard = session
        .mutation_lock
        .read()
        .map_err(|error| (500, error.to_string()))?;
    session.check_open()?;
    let graph = read_candidate_graph(&session.graph_path).map_err(|error| (500, error))?;
    let selected_node = if let Some(node_id) = request.node_id {
        Some(
            graph
                .nodes
                .iter()
                .find(|node| node.id == node_id)
                .ok_or_else(|| {
                    (
                        404,
                        format!("Node {node_id:?} does not exist in the current planning candidate."),
                    )
                })?,
        )
    } else {
        None
    };
    let statuses = if session.revision_run_id.is_some() {
        let runtime = session
            .service
            .runtime
            .lock()
            .map_err(|error| (500, error.to_string()))?;
        if runtime.state.run_id != session.owner_run_id {
            return Err((409, "Run changed during Planner read".into()));
        }
        runtime.planner_node_statuses(&graph)
    } else {
        Default::default()
    };
    let status_of = |id: &str| statuses.get(id).map(String::as_str).unwrap_or("waiting");
    let project = |node: &Node, mut value: serde_json::Value| {
        value["status"] = status_of(&node.id).into();
        if session.options.isolated_workspaces_enabled {
            value["isolatedWorkspace"] = node.isolated_workspace.unwrap_or(false).into();
        }
        value
    };
    if let Some(node) = selected_node {
        return Ok(project(node, serde_json::json!({ "ok": true, "task": node.task })));
    }
    let nodes: Vec<_> = graph
        .nodes
        .iter()
        .map(|node| project(node, serde_json::json!({ "id": node.id })))
        .collect();
    let edges: Vec<serde_json::Value> = if session.options.feedback_enabled {
        graph
            .edges
            .iter()
            .map(|edge| {
                serde_json::json!({
                    "from": edge.from,
                    "to": edge.to,
                    "feedback": edge.feedback,
                })
            })
            .collect()
    } else {
        graph
            .edges
            .iter()
            .filter(|edge| !edge.feedback)
            .map(|edge| {
                serde_json::json!({
                    "from": edge.from,
                    "to": edge.to,
                })
            })
            .collect()
    };
    Ok(serde_json::json!({
        "ok": true,
        "nodes": nodes,
        "edges": edges,
    }))
}

fn execute_edit_graph(
    session: &ActivePlannerRpc,
    patch: compiler::GraphPatch,
) -> Result<serde_json::Value, (u16, String)> {
    if !session.options.isolated_workspaces_enabled
        && patch.nodes.iter().any(|edit| edit.isolated_workspace.is_some())
    {
        return Err((400, "Unexpected node property.".into()));
    }
    if patch.nodes.is_empty() && patch.edges.is_empty() {
        return Err((
            400,
            "edit_graph requires at least one node or edge edit.".into(),
        ));
    }
    let _guard = session
        .mutation_lock
        .write()
        .map_err(|error| (500, error.to_string()))?;
    session.check_open()?;
    let previous_graph =
        read_candidate_graph(&session.graph_path).map_err(|error| (500, error))?;

    // Capture live Runtime revision context and unremovable published nodes
    // right now under the Run mutex (never stale launch-time env snapshots,
    // and never holding the Run mutex across disk I/O).
    let (revision_context, unremovable_nodes) = if session.revision_run_id.is_some() {
        let runtime = session
            .service
            .runtime
            .lock()
            .map_err(|error| (500, error.to_string()))?;
        if runtime.state.run_id != session.owner_run_id {
            return Err((409, "Run changed during Planner edit".into()));
        }
        (
            Some(runtime.planner_revision_context()),
            runtime.planner_unremovable_nodes(),
        )
    } else {
        (None, Vec::new())
    };

    let mut graph = previous_graph.clone();
    let applied = match compiler::apply_graph_patch(&mut graph, &patch, session.options.feedback_enabled) {
        Ok(applied) => applied,
        Err(diagnostics) => {
            let existing_node_ids: Vec<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
            return Ok(serde_json::json!({
                "ok": false,
                "diagnostics": diagnostics,
                "existingNodeIds": existing_node_ids,
            }));
        }
    };

    let compiled = compiler::compile_with_context(
        &graph,
        Some(&previous_graph),
        false,
        &unremovable_nodes,
        revision_context.as_ref(),
    );
    if !compiled.diagnostics.is_empty() || compiled.plan.is_none() {
        let existing_node_ids: Vec<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
        return Ok(serde_json::json!({
            "ok": false,
            "diagnostics": compiled.diagnostics,
            "existingNodeIds": existing_node_ids,
        }));
    }

    check_planning_cancelled(&session.owner_run_id).map_err(|error| (409, error))?;

    // Atomically persist the validated candidate before updating Runtime preview
    // so disk state and projected preview stay strongly consistent.
    if let Err(message) = write_candidate_graph_atomic(&session.graph_path, &graph) {
        return Ok(serde_json::json!({
            "ok": false,
            "diagnostics": [{ "code": "graph-write", "message": message }],
        }));
    }

    // Synchronously persist PlannerPreviewProgress / PlannerReviewProgress so
    // reloads and snapshot polls see the exact committed candidate immediately.
    if let Ok(mut runtime) = session.service.runtime.lock() {
        if runtime.state.run_id == session.owner_run_id {
            let emitted = if session.options.background_review {
                if runtime.state.review_graph.as_ref() != Some(&graph) {
                    runtime.emit(EventKind::PlannerReviewProgress {
                        graph: graph.clone(),
                    })
                } else {
                    Ok(())
                }
            } else if runtime.state.preview_graph.as_ref() != Some(&graph) {
                runtime.emit(EventKind::PlannerPreviewProgress {
                    graph: graph.clone(),
                })
            } else {
                Ok(())
            };
            if let Err(error) = emitted {
                // Never publish against a stale preview after accepting a draft.
                runtime.planner_batch_gate = Default::default();
                eprintln!("[Pi^n] [Planner] Cannot persist the draft graph preview: {error}");
            }
        }
    }

    if let Some(callback) = &session.on_graph_preview {
        callback(&graph);
    }
    session.handled_edit.store(true, Ordering::SeqCst);

    let warnings: Vec<String> = compiled
        .mutation_warnings
        .unwrap_or_default()
        .into_iter()
        .filter(|warning| {
            warning.code != "W303" && (session.options.feedback_enabled || warning.code != "W302")
        })
        .map(|warning| warning.message)
        .collect();
    let rerun_risk = compiled.revision_impact.map(|impact| impact.rerun_count);

    let mut response = serde_json::json!({
        "ok": true,
        "summary": applied.summary,
        "warnings": warnings,
        "notes": applied.notes,
    });
    if let Some(count) = rerun_risk {
        response["rerunRisk"] = serde_json::json!(count);
    }
    Ok(response)
}

pub(super) fn handle_planner_rpc_request(
    mut request: tiny_http::Request,
    endpoint: &str,
    has_origin: bool,
) {
    // Internal loopback RPCs are only for the local Planner process, never
    // browser origins.
    if has_origin {
        respond_closed(
            request,
            403,
            &[("Content-Type", "application/json")],
            br#"{"ok":false,"error":"Origin header not allowed on internal endpoint"}"#,
        );
        return;
    }
    let is_json = request.headers().iter().any(|header| {
        header.field.equiv("Content-Type")
            && header
                .value
                .as_str()
                .split(';')
                .next()
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    });
    if request.method() != &tiny_http::Method::Post || !is_json {
        respond_closed(
            request,
            415,
            &[("Content-Type", "application/json")],
            br#"{"ok":false,"error":"JSON POST required"}"#,
        );
        return;
    }
    let bearer = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Authorization"))
        .and_then(|header| header.value.as_str().strip_prefix("Bearer "));
    let Some(session) = bearer.and_then(lookup_planner_rpc) else {
        respond_closed(
            request,
            401,
            &[("Content-Type", "application/json")],
            br#"{"ok":false,"error":"Invalid or expired Planner RPC token"}"#,
        );
        return;
    };

    const MAX_PLANNER_RPC_BYTES: usize = 16 * 1024 * 1024;
    let body_res = read_json_request_body(request.as_reader(), MAX_PLANNER_RPC_BYTES);
    let body = match body_res {
        Ok(value) => value,
        Err(error) => {
            let payload = serde_json::json!({ "ok": false, "error": error }).to_string();
            respond_closed(
                request,
                400,
                &[
                    ("Cache-Control", "no-store"),
                    ("Content-Type", "application/json"),
                ],
                payload.as_bytes(),
            );
            return;
        }
    };

    let outcome = match endpoint {
        "read_graph" => match serde_json::from_value::<ReadGraphRequest>(body) {
            Ok(request) => execute_read_graph(&session, request),
            Err(error) => Err((400, format!("Invalid read_graph payload: {error}"))),
        },
        "edit_graph" => match serde_json::from_value::<compiler::GraphPatch>(body) {
            Ok(patch) => execute_edit_graph(&session, patch),
            Err(error) => Err((400, format!("Invalid edit_graph payload: {error}"))),
        },
        _ => Err((404, "Unknown internal planner endpoint".into())),
    };

    match outcome {
        Ok(payload) => {
            let text = payload.to_string();
            respond_closed(
                request,
                200,
                &[
                    ("Cache-Control", "no-store"),
                    ("Content-Type", "application/json"),
                ],
                text.as_bytes(),
            );
        }
        Err((status, error)) => {
            let payload = serde_json::json!({ "ok": false, "error": error }).to_string();
            respond_closed(
                request,
                status,
                &[
                    ("Cache-Control", "no-store"),
                    ("Content-Type", "application/json"),
                ],
                payload.as_bytes(),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn test_service(root: &std::path::Path) -> Arc<Service> {
        let runtime = Runtime::open(root).unwrap();
        Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: root.join("pi-n-planner.ts"),
        })
    }

    #[test]
    fn planner_rpc_applies_patch_reduces_writes_preview_and_enforces_live_constraints() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("repo");
        fs::create_dir_all(&source).unwrap();
        let data = temp.path().join("data");
        let service = test_service(&data);

        // Seed a published graph with a completed dependency chain and an
        // unrelated, interrupted node.
        let initial_graph = Graph {
            nodes: vec![
                Node { isolated_workspace: None, id: "a".into(), task: "A".into() },
                Node { isolated_workspace: None, id: "b".into(), task: "B".into() },
                Node { isolated_workspace: None, id: "independent".into(), task: "Independent".into() },
            ],
            edges: vec![Edge {
                from: "a".into(),
                to: "b".into(),
                feedback: false,
            }],
        };
        let run_id = {
            let mut runtime = service.runtime.lock().unwrap();
            let config: Config = serde_json::from_value(serde_json::json!({
                "repository": source.to_string_lossy(),
                "model": "test/model",
            }))
            .unwrap();
            runtime.create(initial_graph.clone(), config).unwrap();
            runtime.set_route("graph").unwrap();
            runtime.emit(EventKind::Approved { base: "base".into() }).unwrap();
            // A slot head is not proof of delivery. Record each producer and
            // publish only A, as a live Run would before B's handoff.
            for node in ["a", "b"] {
                let execution_id = format!("execution-{node}");
                runtime.emit(EventKind::Started {
                    execution: serde_json::from_value(serde_json::json!({
                        "id":execution_id, "node":node, "attempt":1, "revision":1,
                        "sessionId":node, "worktree":source, "before":"base",
                        "status":"running", "startedAt":1
                    })).unwrap(),
                    message_sequences: None,
                    fresh_restart: false,
                }).unwrap();
                runtime.emit(EventKind::Finished {
                    execution_id, head: format!("head-{node}"),
                    output: String::new(), output_bytes: 0, metrics: None,
                }).unwrap();
            }
            runtime.emit(EventKind::PublicationStarted {
                repository: source.to_string_lossy().into_owned(),
                heads: vec!["head-a".into()],
            }).unwrap();
            runtime.emit(EventKind::PublicationCompleted { head: "head-a".into() }).unwrap();
            let independent = runtime.state.nodes.get_mut("independent").unwrap();
            independent.status = "failed".into();
            independent.failure_kind = Some(crate::model::FailureKind::UserPaused);
            independent.error = Some("paused by user".into());
            runtime.state.run_id.clone()
        };

        let graph_path = temp.path().join("graph-turn.json");
        fs::write(&graph_path, serde_json::to_vec(&initial_graph).unwrap()).unwrap();

        let observed_previews: Arc<StdMutex<Vec<Graph>>> = Arc::new(StdMutex::new(Vec::new()));
        let previews_clone = observed_previews.clone();
        let guard = register_planner_rpc(
            1421,
            service.clone(),
            run_id.clone(),
            Some(run_id.clone()),
            graph_path.clone(),
            PlannerRpcOptions {
                feedback_enabled: true,
                isolated_workspaces_enabled: true,
                background_review: false,
            },
            Some(Arc::new(move |graph: &Graph| {
                previews_clone.lock().unwrap().push(graph.clone());
            })),
        )
        .unwrap();

        let session = lookup_planner_rpc(guard.token()).unwrap();

        let overview = execute_read_graph(&session, ReadGraphRequest::default()).unwrap();
        assert_eq!(overview["nodes"], serde_json::json!([
            { "id": "a", "status": "completed", "isolatedWorkspace": false },
            { "id": "b", "status": "awaiting_integration", "isolatedWorkspace": false },
            { "id": "independent", "status": "paused", "isolatedWorkspace": false },
        ]));
        let detail = execute_read_graph(&session, ReadGraphRequest { node_id: Some("b".into()) }).unwrap();
        assert_eq!(detail, serde_json::json!({ "ok": true, "status": "awaiting_integration", "task": "B", "isolatedWorkspace": false }));
        assert_eq!(service.runtime.lock().unwrap().state.nodes["b"].status, "completed");

        // The same RPC session sees a newly pinned publication immediately.
        // Its files are not available yet, but removing an input is no longer safe.
        service.runtime.lock().unwrap().emit(EventKind::PublicationStarted {
            repository: source.to_string_lossy().into_owned(),
            heads: vec!["head-b".into()],
        }).unwrap();
        let pinned = execute_edit_graph(&session, compiler::GraphPatch {
            nodes: vec![compiler::NodeEdit { isolated_workspace: None, id: "b".into(), task: None, delete: true }],
            edges: vec![],
        }).unwrap();
        assert_eq!(pinned["diagnostics"][0]["code"], "E210");
        let read_b = || execute_read_graph(&session, ReadGraphRequest { node_id: Some("b".into()) }).unwrap();
        assert_eq!(read_b()["status"], "awaiting_integration");

        // 1. Live unremovable constraint rejects deleting published node `a`.
        let rejected = execute_edit_graph(
            &session,
            compiler::GraphPatch {
                nodes: vec![compiler::NodeEdit {
                    isolated_workspace: None,
                    id: "a".into(),
                    task: None,
                    delete: true,
                }],
                edges: vec![],
            },
        )
        .unwrap();
        assert_eq!(rejected["ok"], false);
        assert_eq!(rejected["diagnostics"][0]["code"], "E210");

        // 2. Inserting `mid` between `a` and `b` + modifying `a` prunes `a -> b`,
        //    emits live W304 rerun risk, writes graph_path, persists
        //    PlannerPreviewProgress, and fires on_graph_preview synchronously.
        let ok = execute_edit_graph(
            &session,
            compiler::GraphPatch {
                nodes: vec![
                    compiler::NodeEdit {
                        isolated_workspace: Some(false),
                        id: "a".into(),
                        task: Some("A v2".into()),
                        delete: false,
                    },
                    compiler::NodeEdit {
                        isolated_workspace: Some(true),
                        id: "mid".into(),
                        task: Some("Mid".into()),
                        delete: false,
                    },
                ],
                edges: vec![
                    compiler::EdgeEdit {
                        from: "a".into(),
                        to: "mid".into(),
                        feedback: None,
                        delete: false,
                    },
                    compiler::EdgeEdit {
                        from: "mid".into(),
                        to: "b".into(),
                        feedback: None,
                        delete: false,
                    },
                ],
            },
        )
        .unwrap();
        assert_eq!(ok["ok"], true);
        assert_eq!(ok["rerunRisk"], 2, "both delivered and awaiting-integration nodes would rerun");
        assert!(ok["notes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|line| line.as_str().unwrap_or("").contains("a → b (via a → mid → b)")));

        // Disk file, Runtime preview_graph, and callback all match the reduced graph.
        let on_disk = read_candidate_graph(&graph_path).unwrap();
        assert!(!on_disk.edges.iter().any(|e| e.from == "a" && e.to == "b"));
        assert_eq!(on_disk.nodes.len(), 4);
        {
            let runtime = service.runtime.lock().unwrap();
            assert_eq!(runtime.state.preview_graph.as_ref(), Some(&on_disk));
        }
        assert_eq!(observed_previews.lock().unwrap().len(), 1);
        assert_eq!(observed_previews.lock().unwrap()[0], on_disk);

        // 3. The read projects the candidate, but does not change the Run.
        let read_out = execute_read_graph(&session, ReadGraphRequest::default()).unwrap();
        assert_eq!(read_out["nodes"], serde_json::json!([
            { "id": "a", "status": "waiting", "isolatedWorkspace": false },
            { "id": "b", "status": "waiting", "isolatedWorkspace": false },
            { "id": "independent", "status": "paused", "isolatedWorkspace": false },
            { "id": "mid", "status": "waiting", "isolatedWorkspace": true },
        ]));
        assert_eq!(read_out["edges"].as_array().unwrap().len(), 2);
        let detail = execute_read_graph(
            &session,
            ReadGraphRequest { node_id: Some("a".into()) },
        )
        .unwrap();
        assert_eq!(detail, serde_json::json!({ "ok": true, "status": "waiting", "task": "A v2", "isolatedWorkspace": false }));
        assert_eq!(service.runtime.lock().unwrap().state.nodes["a"].status, "completed");

        // Restore the draft to observe the same result after delivery.
        write_candidate_graph_atomic(&graph_path, &initial_graph).unwrap();
        service.runtime.lock().unwrap().emit(EventKind::PublicationCompleted { head: "merged".into() }).unwrap();
        assert_eq!(read_b()["status"], "completed");

        // 4. Token is revoked immediately on guard drop.
        let token = guard.token().to_string();
        drop(guard);
        assert!(lookup_planner_rpc(&token).is_none());
    }

    #[test]
    fn planner_rpc_close_drains_edits_and_rejects_previously_looked_up_requests() {
        let temp = tempfile::tempdir().unwrap();
        let service = test_service(temp.path());
        let run = service.runtime.lock().unwrap().state.run_id.clone();
        let path = temp.path().join("candidate.json");
        let graph = Graph::default();
        write_candidate_graph_atomic(&path, &graph).unwrap();
        let register = || {
            register_planner_rpc(
                1421, service.clone(), run.clone(), None, path.clone(), PlannerRpcOptions::default(), None,
            ).unwrap()
        };
        let guard = register();
        let old = lookup_planner_rpc(guard.token()).unwrap();
        // Simulate one edit inside the gate and another still reading its body.
        let admitted = old.mutation_lock.write().unwrap();
        let closing = std::thread::spawn(move || drop(guard));
        let start = std::time::Instant::now();
        while !old.closed.load(Ordering::Acquire) {
            assert!(start.elapsed() < std::time::Duration::from_secs(5));
            std::thread::yield_now();
        }
        assert!(!closing.is_finished());
        drop(admitted);
        closing.join().unwrap();

        let next = register();
        let patch = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"late", "task":"late"}]
        })).unwrap();
        assert_eq!(execute_edit_graph(&old, patch).unwrap_err().0, 409);
        assert_eq!(execute_read_graph(&old, ReadGraphRequest::default()).unwrap_err().0, 409);
        assert_eq!(read_candidate_graph(&path).unwrap(), graph);
        assert!(service.runtime.lock().unwrap().state.preview_graph.is_none());
        let current = lookup_planner_rpc(next.token()).unwrap();
        assert!(execute_read_graph(&current, ReadGraphRequest::default()).is_ok());
        let hidden_field = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"private", "task":"test", "isolatedWorkspace":true}]
        })).unwrap();
        assert_eq!(execute_edit_graph(&current, hidden_field).unwrap_err().0, 400);
        assert_eq!(read_candidate_graph(&path).unwrap(), graph);
    }

    #[test]
    fn planner_rpc_http_endpoint_enforces_auth_and_rejects_browser_origins() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let service = test_service(&data);
        let graph_path = temp.path().join("graph-http.json");
        let initial = Graph {
            nodes: vec![],
            edges: vec![],
        };
        fs::write(&graph_path, serde_json::to_vec(&initial).unwrap()).unwrap();

        let server = Arc::new(tiny_http::Server::http(("127.0.0.1", 0)).unwrap());
        let port = bound_server_port(&server).unwrap();
        let web_root = temp.path().join("web");
        fs::create_dir_all(&web_root).unwrap();
        let guard = register_planner_rpc(
            port,
            service.clone(),
            String::new(),
            None,
            graph_path.clone(),
            PlannerRpcOptions::default(),
            None,
        )
        .unwrap();
        let token = guard.token().to_string();

        let srv = server.clone();
        let svc = service.clone();
        let web = web_root.clone();
        let handle = thread::spawn(move || {
            for _ in 0..6 {
                if let Ok(req) = srv.recv() {
                    handle_http_request(req, &svc, &web, port);
                }
            }
        });

        let send = |headers: &[(&str, &str)], body: &str, path: &str| -> (u16, String) {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut raw = format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            for (k, v) in headers {
                raw.push_str(&format!("{k}: {v}\r\n"));
            }
            raw.push_str("\r\n");
            raw.push_str(body);
            stream.write_all(raw.as_bytes()).unwrap();
            let mut reply = String::new();
            stream.read_to_string(&mut reply).unwrap();
            let status = reply
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|code| code.parse::<u16>().ok())
                .unwrap_or(0);
            let body = reply.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
            (status, body)
        };

        // 1. Browser Origin header is rejected with 403 even with a valid token.
        let auth_header = format!("Bearer {token}");
        let origin_header = format!("http://127.0.0.1:{port}");
        let (status, _) = send(
            &[("Origin", &origin_header), ("Authorization", &auth_header)],
            "{}",
            "/internal/planner/read_graph",
        );
        assert_eq!(status, 403);

        // 2. Wrong token is rejected with 401.
        let (status, _) = send(
            &[("Authorization", "Bearer wrong-token")],
            "{}",
            "/internal/planner/read_graph",
        );
        assert_eq!(status, 401);

        // 3. Valid edit_graph commits atomically over loopback HTTP.
        let (status, body) = send(
            &[("Authorization", &auth_header)],
            r#"{"nodes":[{"id":"alpha","task":"Build alpha"}],"edges":[]}"#,
            "/internal/planner/edit_graph",
        );
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true);

        // 4. An overview returns the candidate node summary; selecting the
        //    node returns its complete task. Unknown IDs are errors.
        let (status, body) = send(
            &[("Authorization", &auth_header)],
            "{}",
            "/internal/planner/read_graph",
        );
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["nodes"], serde_json::json!([{ "id": "alpha", "status": "waiting" }]));
        let (status, body) = send(
            &[("Authorization", &auth_header)],
            r#"{"node_id":"alpha"}"#,
            "/internal/planner/read_graph",
        );
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed, serde_json::json!({ "ok": true, "status": "waiting", "task": "Build alpha" }));
        let (status, _) = send(
            &[("Authorization", &auth_header)],
            r#"{"node_id":"missing"}"#,
            "/internal/planner/read_graph",
        );
        assert_eq!(status, 404);

        handle.join().unwrap();
        drop(guard);
    }
}
