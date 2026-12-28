use super::*;
#[cfg(feature = "fixture")]
use crate::scheduler::DispatchMode;

#[cfg(feature = "fixture")]
#[path = "workspace_policy_tests/planner_workspaces.rs"]
mod planner_workspaces;

#[path = "workspace_policy_tests/batch_dispatch.rs"]
mod batch_dispatch;

#[path = "workspace_policy_tests/private_delivery.rs"]
mod private_delivery;

#[cfg(feature = "fixture")]
#[path = "workspace_policy_tests/private_pipeline.rs"]
mod private_pipeline;

#[cfg(feature = "fixture")]
#[path = "workspace_policy_tests/private_recovery.rs"]
mod private_recovery;

#[path = "workspace_policy_tests/shared_dispatch.rs"]
mod shared_dispatch;

#[path = "workspace_batch_regression_tests.rs"]
mod batch_regressions;

fn graph(names: &[&str], edges: &[(&str, &str)]) -> Graph {
    Graph {
        nodes: names
            .iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: (*name).into(),
                task: (*name).into(),
            })
            .collect(),
        edges: edges
            .iter()
            .map(|(from, to)| Edge {
                from: (*from).into(),
                to: (*to).into(),
                feedback: false,
            })
            .collect(),
    }
}

fn planned(names: &[&str], private: &[&str], edges: &[(&str, &str)]) -> Graph {
    let mut graph = graph(names, edges);
    for node in &mut graph.nodes {
        node.isolated_workspace = Some(private.contains(&node.id.as_str()));
    }
    graph
}

/// A single reader of all these results needs one complete write-back.
#[cfg(feature = "fixture")]
fn with_shared_join(mut plan: Graph, parents: &[&str]) -> Graph {
    plan.nodes.push(Node {
        id: "reader".into(),
        task: "verify all outputs".into(),
        isolated_workspace: Some(false),
    });
    plan.edges.extend(parents.iter().map(|&from| Edge {
        from: from.into(), to: "reader".into(), feedback: false,
    }));
    plan
}

#[cfg(feature = "fixture")]
fn finish_reader(runtime: &mut Runtime) {
    let readers = runtime.jobs().unwrap();
    assert_eq!(readers.len(), 1);
    assert_eq!(readers[0].execution.node, "reader");
    finish_shared(runtime, &readers[0], "verified");
}

fn private_graph(names: &[&str], edges: &[(&str, &str)]) -> Graph {
    planned(names, names, edges)
}

// The Run switch permits private nodes; it never supplies their placement.
// Leave omitted choices to the same normalization as a real Compile Run.
fn adaptive(git: bool, plan: Graph, allow_private: bool, limit: usize) -> (TempDir, PathBuf, Runtime) {
    // Let dispatch create the first snapshot only if a private node needs it.
    let (temp, source, mut runtime, mut config) = runtime_fixture(git, &plan);
    config.isolated_workspaces_enabled = allow_private;
    config.max_parallel = limit;
    runtime.create(plan, config).unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    (temp, source, runtime)
}

/// These workers skip Pi. Still provide the writer a later admission
/// must measure, without overwriting an explicitly staged history.
fn retain_test_writer(runtime: &Runtime, job: &Job, output: &str) {
    if !runtime.node_session_missing(&job.execution) {
        return;
    }
    if let Some(source) = &job.session_fork {
        crate::session_branch::fork_session(
            &runtime.root.join("sessions").join(&source.id), &source.session_id, Path::new(&source.worktree),
            &runtime.node_session_directory(&job.execution).unwrap(), &job.execution.session_id, Path::new(&job.execution.worktree),
        ).unwrap();
    }
    feedback_continuation::record_feedback_input(&runtime.root, job).unwrap();
    append_pi_turn(runtime, job, output);
}

fn finish_shared(runtime: &mut Runtime, job: &Job, output: &str) {
    assert!(job.source_direct);
    retain_test_writer(runtime, job, output);
    runtime
        .finish(&job.execution, Ok((String::new(), output.into())))
        .unwrap();
}

#[cfg(feature = "fixture")]
fn prepare_private(runtime: &mut Runtime, job: &mut Job) {
    assert!(!job.source_direct);
    assert_admitted_source(runtime, job);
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

#[cfg(feature = "fixture")]
fn finish_private(runtime: &mut Runtime, job: &Job, file: &str, output: &str) {
    retain_test_writer(runtime, job, output);
    let path = Path::new(&job.execution.worktree);
    let repository = runtime.source_repository().unwrap().unwrap();
    fs::write(
        path.join(file),
        format!("{} attempt {}", job.execution.node, job.execution.attempt),
    )
    .unwrap();
    let head = workspace::snapshot_node_for_run(
        path,
        &repository,
        &job.execution.node,
        Some(&runtime.state.run_id),
    )
    .unwrap();
    runtime
        .finish(&job.execution, Ok((head, output.into())))
        .unwrap();
}

/// Check the receipt before Git composition. A file check alone cannot detect
/// an extra pinned head whose tree is already contained in another result.
#[cfg(feature = "fixture")]
fn assert_delivery(runtime: &Runtime, producers: &[&str], consumers: &[&str]) {
    assert_eq!(runtime.state.phase, "publishing");
    let expected: BTreeSet<_> = producers.iter()
        .map(|id| runtime.state.latest_attempt(id).unwrap().after.clone().unwrap())
        .collect();
    let publication = runtime.state.publication.as_ref().unwrap();
    assert_eq!(publication.heads, expected.into_iter().collect::<Vec<_>>());
    assert_eq!(runtime.state.batch_handoff.as_ref().unwrap().consumers, consumers);
}

/// Exercise the same recoverable publication boundary as the server, without
/// launching a model. All file transfers still go through real Git publication.
#[cfg(feature = "fixture")]
pub(super) fn deliver_batch(runtime: &mut Runtime) {
    assert_eq!(runtime.state.phase, "publishing");
    assert!(runtime
        .state
        .batch_handoff
        .as_ref()
        .unwrap()
        .recovery_execution_ids
        .is_empty());
    let publication = runtime.state.publication.clone().unwrap();
    let head = crate::graph_merge::merge_graph_scoped(
        Path::new(&publication.repository),
        &publication.heads,
        &runtime.exclusions().unwrap(),
        |_| Err("unexpected publication conflict".into()),
    )
    .unwrap();
    runtime
        .emit_outputs(vec![EventKind::PublicationCompleted { head }])
        .unwrap();
    assert_eq!(
        runtime.state.phase, "running",
        "delivery alone never completes unfinished nodes"
    );
}
