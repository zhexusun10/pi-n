use super::*;
use tempfile::TempDir;

#[path = "runtime_tests/consistency.rs"]
mod consistency;

#[path = "runtime_tests/cleanup.rs"]
mod cleanup;

#[path = "runtime_tests/conversation_edits.rs"]
mod conversation_edits;

#[path = "runtime_tests/input_delivery.rs"]
mod input_delivery;

#[path = "runtime_tests/execution_controls.rs"]
mod execution_controls;

#[path = "runtime_tests/graph_revision.rs"]
mod graph_revision;

#[path = "runtime_tests/node_followup.rs"]
mod node_followup;

#[path = "runtime_tests/node_merger.rs"]
mod node_merger;

#[path = "runtime_tests/post_publication.rs"]
mod post_publication;

#[path = "runtime_tests/publication.rs"]
mod publication;

#[path = "runtime_tests/scheduling_and_feedback.rs"]
mod scheduling_and_feedback;

#[path = "runtime_tests/workspace_handoff.rs"]
mod workspace_handoff;

#[path = "runtime_tests/workspace_preparation.rs"]
mod workspace_preparation;

#[path = "workspace_policy_tests.rs"]
mod workspace_policy;

#[path = "node_model_tests.rs"]
mod node_models;

#[path = "composer_model_tests.rs"]
mod composer_models;

#[path = "manual_node_tests.rs"]
mod manual_node;

#[path = "failure_recovery_tests.rs"]
mod failure_recovery;

#[path = "node_message_queue_tests.rs"]
mod node_message_queue;

#[path = "feedback_continuation_tests.rs"]
mod feedback_continuation_tests;

#[cfg(feature = "fixture")]
#[path = "feedback_workspace_tests.rs"]
mod feedback_workspace;

#[cfg(feature = "fixture")]
#[path = "recovery_workspace_tests.rs"]
mod recovery_workspace;

#[cfg(feature = "fixture")]
#[path = "serial_workspace_tests.rs"]
mod serial_workspace;

const OPENING_TEXT: &str = "self-contained task";

/// A source and user settings are sufficient for Direct. No task graph,
/// Planner input directory or feedback prompt is installed here.
fn runtime_project(git: bool) -> (TempDir, PathBuf, Runtime, Config) {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("tracked.txt"), "original").unwrap();
    fs::write(source.join("deleted.txt"), "delete during planning").unwrap();
    if git {
        workspace::git(&source, &["init", "-q"]).unwrap();
        workspace::git(&source, &["add", "-A"]).unwrap();
        workspace::git(&source, &["commit", "-q", "-m", "base"]).unwrap();
    }
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source, "model": "test/model", "maxParallel": 2, "maxFeedback": 1,
        "isolatedWorkspacesEnabled": true
    }))
    .unwrap();
    let runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    (temp, source, runtime, config)
}

/// Compile fixtures also supply the prompts for feedback edges.
fn runtime_fixture(git: bool, graph: &Graph) -> (TempDir, PathBuf, Runtime, Config) {
    let (temp, source, runtime, mut config) = runtime_project(git);
    config.feedback_enabled = graph.edges.iter().any(|edge| edge.feedback);
    fs::create_dir_all(runtime.root.join("prompts")).unwrap();
    fs::write(
        runtime.root.join("prompts/feedback-returned.md"),
        "{{node}}\n[fixture: feedback returned from {{target}}]",
    )
    .unwrap();
    fs::write(
        runtime.root.join("prompts/feedback-updated.md"),
        "{{node}}\n[fixture: upstream {{target}} updated]",
    )
    .unwrap();
    (temp, source, runtime, config)
}

fn register_workspace_cleanup(temp: &TempDir, runtime: &Runtime) {
    runtime
        .store
        .remember_cleanup_targets(
            &runtime.state.run_id,
            &BTreeSet::from([crate::cleanup::Target::Workspace {
                parent: temp.path().canonicalize().unwrap(),
                bucket: ".pi-n-worktrees".into(),
                owner: runtime.state.run_id.clone(),
                checkout: None,
            }]),
        )
        .unwrap();
}

// Settings commands still take a full user preferences document. Only
// model fields and the project come from a Direct conversation.
fn model_settings_request(state: &Snapshot) -> Config {
    if !state.is_direct() {
        return state.mode.compile_view().config.clone().unwrap();
    }
    assert!(state.mode.compile_view().config.is_none());
    let profile = state.execution_config().unwrap();
    assert!(profile.environment.is_none());
    assert!(profile.role_models.keys().all(|name| name == "nodeAgent"));
    Config {
        repository: profile.repository,
        model: profile.model,
        thinking_level: profile.thinking_level,
        role_models: profile.role_models,
        ..Config::default()
    }
}

fn assert_direct_slot(state: &Snapshot, text: &str) {
    assert!(state.is_direct() && state.execution_admitted());
    assert_eq!(state.original_goal, text);
    assert_eq!(state.mode.compile_view().graph, Graph::default());
    assert!(state.mode.compile_view().plan.is_none() && state.mode.compile_view().config.is_none());
    assert!(state.direct_config().is_some());
    assert_eq!(state.nodes.len(), 1);
    assert!(state.nodes.contains_key("task"));
    let graph = state.projected_graph();
    assert_eq!(graph.nodes.len(), 1);
    assert_eq!(graph.nodes[0].id, "task");
    assert_eq!(graph.nodes[0].task, text);
    assert!(graph.nodes[0].isolated_workspace.is_none() && graph.edges.is_empty());
    let plan = state.projected_plan();
    let slot = Option::as_ref(plan.as_ref()).unwrap();
    assert_eq!(slot.root_nodes, ["task"]);
    assert_eq!(slot.terminals, ["task"]);
    assert_eq!(slot.execution_batches, vec![vec!["task".to_owned()]]);
    for metadata in [false, true] {
        let view = crate::snapshot_view::snapshot_wire(state, metadata).unwrap();
        assert_eq!(view["graph"], serde_json::to_value(graph.as_ref()).unwrap());
        assert_eq!(view["plan"], serde_json::to_value(slot).unwrap());
        assert_eq!(view["config"], serde_json::to_value(state.direct_config().unwrap()).unwrap());
        assert!(view.get("approved").is_none() && view.get("approvalSequence").is_none());
    }
}

fn setup_direct(git: bool) -> (TempDir, PathBuf, Runtime) {
    let (temp, source, mut runtime, config) = runtime_project(git);
    runtime.open_direct_fixture(OPENING_TEXT.into(), config, None).unwrap();
    register_workspace_cleanup(&temp, &runtime);
    (temp, source, runtime)
}

fn setup_admitted(route: &str, graph: Graph) -> (TempDir, PathBuf, Runtime) {
    if route == "serial" {
        return setup_direct(true);
    }
    assert_eq!(route, "graph");
    let (temp, source, mut runtime) = setup(true, graph);
    runtime.approve().unwrap();
    (temp, source, runtime)
}

fn setup(git: bool, graph: Graph) -> (TempDir, PathBuf, Runtime) {
    let (temp, source, mut runtime, config) = runtime_fixture(git, &graph);
    if !git {
        workspace::verify(&source).unwrap();
    }
    let mut graph = graph;
    for node in &mut graph.nodes {
        node.isolated_workspace.get_or_insert(true);
    }
    runtime.create(graph, config).unwrap();
    register_workspace_cleanup(&temp, &runtime);
    runtime
        .store
        .select_run(Some(&runtime.state.run_id))
        .unwrap();
    runtime.set_route("graph").unwrap();
    (temp, source, runtime)
}

fn single() -> Graph {
    Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: OPENING_TEXT.into(),
        }],
        edges: vec![],
    }
}

/// Private dispatch must already have a sealed source; tests must not
/// compensate for a missing preflight by collecting a second snapshot.
fn assert_admitted_source(runtime: &Runtime, job: &Job) {
    if !runtime.is_serial() && !job.in_source() {
        assert!(!job.expected_source_head.is_empty());
    }
}

fn prepare_edit_job(runtime: &mut Runtime, job: &Job) {
    assert_admitted_source(runtime, job);
    if !runtime.is_serial() && !job.in_source() {
        let root = runtime.root.clone();
        let result = perform_with_merger(
            job,
            &root,
            |_| {},
            |head| {
                runtime.emit(EventKind::Prepared {
                    execution_id: job.execution.id.clone(),
                    head,
                })?;
                Err("prepared only".into())
            },
            |_| Err("unexpected composition conflict".into()),
        );
        assert_eq!(result.unwrap_err().as_str(), "prepared only");
    }
}

/// Pi has persisted the opening before a model failure, without a reply.
pub(crate) fn record_session(runtime: &Runtime, execution: &Execution) {
    let directory = runtime.root.join("sessions").join(&execution.id);
    fs::create_dir_all(&directory).unwrap();
    let input = runtime.state.turn_input(&execution.id).unwrap();
    let header = serde_json::json!({"type":"session","version":3,"piNFormat":1,
        "piNRunId":runtime.state.run_id,"id":execution.session_id,"cwd":execution.worktree});
    let user = serde_json::json!({"type":"message","id":"opening","parentId":null,
        "message":{"role":"user","content":input.text,"piNTurnId":input.turn_id}});
    fs::write(directory.join(format!("test_{}.jsonl", execution.session_id)),
        format!("{header}\n{user}\n")).unwrap();
}

/// Model the same completed user/assistant pair in Pi and in the attempt log.
/// A resumed turn extends the original writer, never a second root or a new file.
fn record_pi_turn(runtime: &mut Runtime, job: &Job, answer: &str) {
    let e = &job.execution;
    let path = Path::new(&e.worktree);
    if job.in_source() {
        assert_eq!(path, Path::new(&job.config.repository));
        runtime
            .emit(EventKind::Prepared {
                execution_id: e.id.clone(),
                head: String::new(),
            })
            .unwrap();
    } else {
        assert!(workspace::has_private_git(path));
        assert!(runtime.state.events.iter().any(|event| matches!(
            &event.kind, EventKind::Prepared { execution_id, .. } if execution_id == &e.id
        )));
    }
    let text = append_pi_turn(runtime, job, answer);
    runtime.emit(EventKind::Output { execution_id: e.id.clone(), text }).unwrap();
}

impl Runtime {
    /// Simulate Pi for tests that dispatch jobs without running the worker.
    /// A resumed turn appends to its original writer; a fork first inherits history.
    pub(crate) fn simulate_pi_turn(&self, job: &Job, answer: &str) {
        if let Some(source) = job.fork_source() {
            crate::session_branch::fork_session(
                &self.root.join("sessions").join(&source.id),
                &source.session_id,
                Path::new(&source.worktree),
                &self.node_session_directory(&job.execution).unwrap(),
                &job.execution.session_id,
                Path::new(&job.execution.worktree),
            ).unwrap();
        }
        feedback_continuation::record_feedback_input(&self.root, job).unwrap();
        append_pi_turn(self, job, answer);
    }

    /// These process fixtures exercise workspace preparation (including forks
    /// and feedback boundaries), but emit just the answer instead of running Pi.
    #[cfg(feature = "fixture")]
    pub(crate) fn finish_scripted_worker(&mut self, job: &Job, result: NodeResult) {
        if let Ok((_, answer)) = &result {
            append_pi_turn(self, job, answer);
        }
        self.finish(&job.execution, result).unwrap();
    }

    /// Model a successful worker, including the private checkout and sealed
    /// environment evidence when the Run uses managed workspaces.
    pub(crate) fn finish_test_turn(&mut self, job: &Job, answer: &str) {
        prepare_edit_job(self, job);
        self.simulate_pi_turn(job, answer);
        let head = seal_test_result(self, job, &job.task);
        self.finish(&job.execution, Ok((head, answer.into()))).unwrap();
    }
}

/// Persist the real receipt even when the worker's Output never arrives.
fn append_pi_turn(runtime: &Runtime, job: &Job, answer: &str) -> String {
    use serde_json::{json, Value};
    use std::io::Write;

    let e = &job.execution;
    let path = Path::new(&e.worktree);
    let dir = runtime.node_session_directory(e).unwrap();
    let owner = job.session_origin().unwrap_or(&e.id);
    assert_eq!(dir, runtime.root.join("sessions").join(owner));
    let session = crate::session_branch::find_session_path(&dir, &e.session_id)
        .unwrap()
        .unwrap_or_else(|| {
            assert!(job.fork_source().is_none());
            assert!(job.session_origin().is_none() || job.recovers_initial());
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("test_{}.jsonl", e.session_id));
            let header = json!({"type":"session", "version":3, "piNFormat":1,
                "piNRunId":job.run_id, "id":e.session_id, "cwd":e.worktree});
            fs::write(&file, format!("{header}\n")).unwrap();
            file
        });
    crate::session_branch::validate_session(&dir, &e.session_id, path).unwrap();
    let prior = fs::read_to_string(&session).unwrap();
    let (_, history) = prior.split_once('\n').unwrap();
    let mut parent = history.lines().next_back().map(|line| {
        let entry: Value = serde_json::from_str(line).unwrap();
        entry["id"].as_str().unwrap().to_owned()
    });
    if job.session_origin().is_some() && !job.recovers_initial() {
        assert!(parent.is_some(), "expected a prior Pi turn");
    }
    let mut input = vec![json!({"type":"text", "text":job.task})];
    input.extend(job.images.iter().flatten().map(|image| json!(image)));
    let reply = vec![json!({"type":"text", "text":answer})];
    let mut file = fs::OpenOptions::new().append(true).open(session).unwrap();
    let mut output = String::new();
    for (role, content) in [("user", input), ("assistant", reply)] {
        let id = Uuid::new_v4().to_string();
        let mut message = json!({"role":role, "content":content, "timestamp":now()});
        if role == "user" {
            match job.plan.input.turn() {
                Some(input::Dispatch::User(id)) => message[crate::session_metadata::TURN_ID] = json!(id),
                Some(input::Dispatch::Feedback(id)) => message[crate::session_metadata::FEEDBACK_ID] = json!(id),
                None => continue,
            }
        }
        let entry = json!({"type":"message", "id":id, "parentId":parent, "message":message});
        writeln!(file, "{entry}").unwrap();
        parent = Some(id);
        output.push_str(&format!("{}\n", json!({"type":"message_end","message":message})));
    }
    output
}

/// Finish a prepared turn without launching Pi. A session can resume in place
/// only while its cwd survives; managed runs also need the sealed result.
fn finish_retained_turn(runtime: &mut Runtime, job: &Job) -> String {
    record_pi_turn(runtime, job, "completed");
    finish_prepared_turn(runtime, job, &job.task)
}

/// Managed publication requires the same sealed result as a retained turn.
fn seal_test_result(runtime: &Runtime, job: &Job, value: &str) -> String {
    let execution = &job.execution;
    let path = Path::new(&execution.worktree);
    let source = Path::new(&job.config.repository);
    if job.in_source() {
        String::new()
    } else {
        fs::write(path.join(format!("{}.txt", execution.node)), value).unwrap();
        let head = workspace::snapshot_node_for_run(path, source, &execution.node, Some(&job.run_id))
            .unwrap();
        if let Some(store) = runtime.environments().unwrap() {
            let input = store.load_record_metadata(&execution.id, "before").unwrap();
            store.seal(path, &input, &head).unwrap();
        }
        head
    }
}

fn finish_prepared_turn(runtime: &mut Runtime, job: &Job, value: &str) -> String {
    let head = seal_test_result(runtime, job, value);
    runtime
        .finish(&job.execution, Ok((head.clone(), "completed".into())))
        .unwrap();
    assert_eq!(runtime.state.nodes[&job.execution.node].status, "completed");
    head
}

/// Complete the single node and run a successful publication for it, leaving
/// the Run in the completed phase with reclaimed publication inputs.
fn publish_single_node() -> (TempDir, PathBuf, Runtime, String) {
    publish_single_node_in(true)
}

fn publish_single_node_in(git: bool) -> (TempDir, PathBuf, Runtime, String) {
    let (temp, source, mut runtime) = setup(git, single());
    runtime.approve().unwrap();
    let mut job = runtime.jobs().unwrap().remove(0);
    prepare_edit_job(&mut runtime, &mut job);
    finish_prepared_turn(&mut runtime, &job, "v1");
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.mode.compile_view().publication.clone().unwrap();
    let published =
        crate::graph_merge::merge_graph(&source, &publication.heads, || Err("conflict".into()))
            .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: published })
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, "completed");
    (temp, source, runtime, publication.heads[0].clone())
}
