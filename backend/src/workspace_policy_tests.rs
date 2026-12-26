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

fn adaptive(git: bool, plan: Graph, isolate: bool, limit: usize) -> (TempDir, PathBuf, Runtime) {
    // Let dispatch create the first snapshot only if a private node needs it.
    let (temp, source, mut runtime, mut config) = runtime_fixture(git, &plan);
    config.isolate_parallel_nodes = isolate;
    config.max_parallel = limit;
    runtime.create(plan, config).unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    (temp, source, runtime)
}

fn finish_shared(runtime: &mut Runtime, job: &Job, output: &str) {
    assert!(job.source_direct);
    runtime
        .finish(&job.execution, Ok((String::new(), output.into())))
        .unwrap();
}

#[cfg(feature = "fixture")]
fn prepare_private(runtime: &mut Runtime, job: &mut Job) {
    assert!(!job.source_direct);
    attach(runtime, job);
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
