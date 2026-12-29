use pi_n::{model::*, runtime::Runtime, workspace};
use std::{fs, path::Path};
use tempfile::TempDir;

fn config(source: &Path) -> Config {
    Config {
        environment: None,
        repository: source.to_string_lossy().into(),
        model: String::new(),
        thinking_level: "medium".into(),
        max_parallel: 2,
        max_feedback: 1,
        auto_approve: false,
        post_task_review: false,
        isolated_workspaces_enabled: true,
        feedback_enabled: false,
        #[cfg(feature = "fixture")]
        engine: "pi".into(),
        #[cfg(feature = "fixture")]
        pi_command: "node".into(),
        #[cfg(feature = "fixture")]
        pi_args: Vec::new(),
        role_models: Default::default(),
    }
}
fn source(root: &Path) -> (std::path::PathBuf, String) {
    pi_n::ensure_test_data_root();
    let path = root.join("source");
    fs::create_dir(&path).unwrap();
    workspace::git(&path, &["init"]).unwrap();
    fs::write(path.join("file"), "initial").unwrap();
    workspace::git(&path, &["add", "-A"]).unwrap();
    workspace::git(&path, &["commit", "-q", "-m", "base"]).unwrap();
    let head = workspace::snapshot_repository(&path).unwrap();
    (path, head)
}

#[test]
fn publication_is_durable_before_completed_and_merger_does_not_mutate_a_node_named_merger() {
    let temp = TempDir::new().unwrap();
    let (source, head) = source(temp.path());
    let root = temp.path().join("runtime");
    let mut runtime = Runtime::open(&root).unwrap();
    // Both nodes write in private workspaces.
    runtime.unbound_state_mut().unwrap().run_id = uuid::Uuid::new_v4().to_string();
    runtime
        .emit(EventKind::Created {
            goal: "Goal".into(),
            graph: Graph {
                nodes: vec![
                    Node {
                        isolated_workspace: Some(true),
                        id: "merger".into(),
                        task: "A real graph node with this name".into(),
                    },
                    Node {
                        isolated_workspace: Some(true),
                        id: "other".into(),
                        task: "Another node".into(),
                    },
                ],
                edges: Vec::new(),
            },
            config: config(&source),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .store
        .select_run(Some(&runtime.state.run_id))
        .unwrap();
    runtime.approve().unwrap();
    for job in runtime.jobs().unwrap() {
        runtime
            .finish(&job.execution, Ok((head.clone(), "completed".into())))
            .unwrap();
    }
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, RunPhase::Publishing);
    assert!(runtime.active());
    assert!(runtime.pause(true).is_err());
    let id = runtime.state.run_id.clone();
    assert_eq!(runtime.store.load(&id).unwrap().phase, RunPhase::Publishing);
    let execution = Execution {
        merger_target: Some(pi_n::model::MergerTarget::Publication),
        id: "merger-execution".into(),
        node: "merger".into(),
        revision: 1,
        attempt: 1,
        session_id: "merger-session".into(),
        worktree: source.to_string_lossy().into(),
        before: head.clone(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::MergerStarted { execution })
        .unwrap();
    runtime
        .emit(EventKind::Output {
            execution_id: "merger-execution".into(),
            text: "live output".into(),
        })
        .unwrap();
    assert_eq!(runtime.state.phase, RunPhase::Merging);
    assert_eq!(runtime.state.nodes["merger"].status.as_str(), "completed");
    assert_eq!(runtime.state.executions.len(), 2);
    assert_eq!(runtime.state.mode.compile_view().mergers[0].output, "live output");
    drop(runtime);

    // Restart never reports success or automatically re-enters the old session.
    let mut runtime = Runtime::open(&root).unwrap();
    assert_eq!(runtime.state.phase, RunPhase::Merging);
    assert_eq!(runtime.state.mode.compile_view().mergers[0].status, "running");
    runtime.recover_on_startup().unwrap();
    assert_eq!(runtime.state.phase, RunPhase::PublicationFailed);
    assert_eq!(runtime.state.mode.compile_view().mergers[0].status, "failed");
    assert!(!runtime.active());
    assert!(runtime
        .state
        .mode.compile_view().publication
        .as_ref()
        .unwrap()
        .error
        .as_ref()
        .unwrap()
        .contains("interrupted"));
    assert!(runtime.pause(false).is_err());
    let original_heads = runtime.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    runtime.retry_publication().unwrap();
    assert_eq!(
        runtime.state.mode.compile_view().publication.as_ref().unwrap().heads,
        original_heads
    );
    assert_eq!(runtime.state.phase, RunPhase::Publishing);
    runtime
        .emit(EventKind::PublicationCompleted { head: head.clone() })
        .unwrap();
    assert_eq!(runtime.state.phase, RunPhase::Running);
    assert!(runtime.jobs().unwrap().is_empty());
    assert_eq!(runtime.state.phase, RunPhase::Completed);
    assert_eq!(
        runtime.state.mode.compile_view().publication.as_ref().unwrap().head.as_ref(),
        Some(&head)
    );
    assert_eq!(runtime.store.load(&id).unwrap().phase, RunPhase::Completed);
    drop(runtime);
    assert_eq!(Runtime::open(&root).unwrap().state.phase, RunPhase::Completed);
}

#[test]
fn load_run_recovers_publication_and_serial_has_no_publication_step() {
    let temp = TempDir::new().unwrap();
    let (source, head) = source(temp.path());
    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    runtime
        .create_with_goal(
            "Serial".into(),
            Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "Work".into(),
                }],
                edges: Vec::new(),
            },
            config(&source),
        )
        .unwrap();
    runtime.approve().unwrap();
    let job = runtime.jobs().unwrap().remove(0);
    assert_eq!(job.execution.worktree, source.to_string_lossy());
    runtime
        .finish(&job.execution, Ok((head.clone(), "completed".into())))
        .unwrap();
    runtime.jobs().unwrap();
    assert_eq!(runtime.state.phase, RunPhase::Completed);
    assert!(runtime.state.mode.compile_view().publication.is_none());
    runtime
        .emit(EventKind::PublicationStarted {
            repository: source.to_string_lossy().into(),
            heads: vec![head],
        })
        .unwrap();
    let run = runtime.state.run_id.clone();
    // Loading an interrupted stored run takes the same recovery path as startup.
    *runtime.unbound_state_mut().unwrap() = Snapshot::default();
    runtime.load_run(&run).unwrap();
    assert_eq!(runtime.state.phase, RunPhase::PublicationFailed);
    let error = runtime.state.mode.compile_view().publication.as_ref().unwrap().error.as_deref().unwrap();
    assert!(error.contains("unknown") && error.contains("verify"), "{error}");
    let stored = runtime.store.load(&run).unwrap();
    assert!(stored.mode.compile_view().published.head.is_none());
    drop(runtime);
    let mut reopened = Runtime::open(&temp.path().join("runtime")).unwrap();
    assert_eq!(reopened.state.events.len(), stored.events.len());
    reopened.recover_on_startup().unwrap();
    assert_eq!(reopened.state.events.len(), stored.events.len());
    assert_eq!(reopened.state.phase, RunPhase::PublicationFailed);
}
