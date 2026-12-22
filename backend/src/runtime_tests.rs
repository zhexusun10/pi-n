use super::*;
use tempfile::TempDir;

#[path = "runtime_tests/cleanup.rs"]
mod cleanup;

#[path = "runtime_tests/conversation_edits.rs"]
mod conversation_edits;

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

/// Prepare the project and prompts before choosing a Run's workspace policy.
fn runtime_fixture(git: bool, graph: &Graph) -> (TempDir, PathBuf, Runtime, Config) {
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
        "feedbackEnabled": graph.edges.iter().any(|edge| edge.feedback)
    }))
    .unwrap();
    let runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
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

fn setup(git: bool, graph: Graph) -> (TempDir, PathBuf, Runtime) {
    let (temp, source, mut runtime, config) = runtime_fixture(git, &graph);
    if !git {
        workspace::verify(&source).unwrap();
    }
    // Exercise a current recorded private scope without launching native workers.
    let nodes = graph.nodes.iter().map(|node| node.id.clone()).collect();
    runtime.create(graph, config).unwrap();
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
    runtime
        .emit(EventKind::WorkspaceIsolationSelected { isolated: true })
        .unwrap();
    runtime
        .emit(EventKind::PrivateBatchSelected { nodes })
        .unwrap();
    runtime
        .store
        .select_run(Some(&runtime.state.run_id))
        .unwrap();
    runtime.set_route("graph").unwrap();
    (temp, source, runtime)
}

fn record_private_batch(runtime: &mut Runtime) {
    let nodes = runtime
        .state
        .graph
        .nodes
        .iter()
        .map(|node| node.id.clone())
        .collect();
    runtime
        .emit(EventKind::WorkspaceIsolationSelected { isolated: true })
        .unwrap();
    runtime
        .emit(EventKind::PrivateBatchSelected { nodes })
        .unwrap();
}

fn single() -> Graph {
    Graph {
        nodes: vec![Node {
            isolated_workspace: None,
            id: "task".into(),
            task: "self-contained task".into(),
        }],
        edges: vec![],
    }
}

/// Emulate the server worker's lazy source materialization for tests that drive
/// jobs directly instead of through `perform`. A no-op for standard Git and
/// serial Runs.
fn attach(runtime: &mut Runtime, job: &mut Job) {
    if job.materialize_source {
        let exclusions = runtime.exclusions().unwrap();
        runtime.attach_job_source(job, &exclusions).unwrap();
    }
}

fn prepare_edit_job(runtime: &mut Runtime, job: &mut Job) {
    attach(runtime, job);
    if !runtime.is_serial() && !job.source_direct {
        let root = runtime.root.clone();
        let result = perform_with_merger(
            job,
            &root,
            &[],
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

/// Model the same completed user/assistant pair in Pi and in the attempt log.
/// A resumed turn extends the original writer, never a second root or a new file.
fn record_pi_turn(runtime: &mut Runtime, job: &Job, answer: &str) {
    use serde_json::{json, Value};
    use std::io::Write;

    let e = &job.execution;
    let path = Path::new(&e.worktree);
    if job.source_direct {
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
    let dir = runtime.node_session_directory(e).unwrap();
    let owner = job.resume_execution_id.as_ref().unwrap_or(&e.id);
    assert_eq!(dir, runtime.root.join("sessions").join(owner));
    let session = crate::session_branch::find_session_path(&dir, &e.session_id)
        .unwrap()
        .unwrap_or_else(|| {
            assert!(job.session_fork.is_none());
            assert!(job.resume_execution_id.is_none() || job.initial_recovery);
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
    if job.resume_execution_id.is_some() && !job.initial_recovery {
        assert!(parent.is_some(), "expected a prior Pi turn");
    }
    let mut input = vec![json!({"type":"text", "text":job.task})];
    input.extend(job.images.iter().flatten().map(|image| json!(image)));
    let reply = vec![json!({"type":"text", "text":answer})];
    let mut file = fs::OpenOptions::new().append(true).open(session).unwrap();
    let mut output = String::new();
    for (role, content) in [("user", input), ("assistant", reply)] {
        let id = Uuid::new_v4().to_string();
        let message = json!({"role":role, "content":content, "timestamp":now()});
        let entry = json!({"type":"message", "id":id, "parentId":parent, "message":message});
        writeln!(file, "{entry}").unwrap();
        parent = Some(id);
        output.push_str(&format!("{}\n", json!({"type":"message_end","message":message})));
    }
    runtime.emit(EventKind::Output { execution_id: e.id.clone(), text: output }).unwrap();
}

/// Finish a prepared turn without launching Pi. A session can resume in place
/// only while its cwd survives; managed runs also need the sealed result.
fn finish_retained_turn(runtime: &mut Runtime, job: &Job) -> String {
    let execution = &job.execution;
    let path = Path::new(&execution.worktree);
    let source = Path::new(&job.config.repository);
    record_pi_turn(runtime, job, "completed");
    let head = if job.source_direct {
        String::new()
    } else {
        fs::write(path.join(format!("{}.txt", execution.node)), &job.task).unwrap();
        let head = workspace::snapshot_node_for_run(path, source, &execution.node, Some(&job.run_id))
            .unwrap();
        if let Some(store) = runtime.environments().unwrap() {
            let input = store.load_record_metadata(&execution.id, "before").unwrap();
            store.seal(path, &input, &head, vec![]).unwrap();
        }
        head
    };
    runtime
        .finish(execution, Ok((head.clone(), "completed".into())))
        .unwrap();
    assert_eq!(runtime.state.nodes[&execution.node].status, "completed");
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
    attach(&mut runtime, &mut job);
    let path = Path::new(&job.execution.worktree);
    workspace::prepare(&source, path, &job.execution.before, &[]).unwrap();
    fs::write(path.join("task.txt"), "v1").unwrap();
    let head = workspace::snapshot_node_for_run(path, &source, "task", Some(&runtime.state.run_id))
        .unwrap();
    runtime
        .finish(&job.execution, Ok((head, "completed".into())))
        .unwrap();
    assert!(runtime.jobs().unwrap().is_empty());
    let publication = runtime.state.publication.clone().unwrap();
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
