use super::*;
use std::sync::{Arc, Barrier};

fn candidate(feedback: bool) -> Graph {
    let mut graph = Graph {
        nodes: ["a", "b", "c"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: Some(false),
                id: name.into(),
                task: format!("Work on {name}"),
            })
            .collect(),
        edges: [("a", "b"), ("b", "c")]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect(),
    };
    if feedback {
        graph.edges.push(Edge {
            from: "c".into(),
            to: "a".into(),
            feedback: true,
        });
    }
    graph
}

fn setup(enabled: bool) -> (tempfile::TempDir, Runtime, Config) {
    let temp = tempfile::tempdir().unwrap();
    let runtime = Runtime::open(temp.path()).unwrap();
    let config = serde_json::from_value(serde_json::json!({
        "repository": "", "model": "", "engine": "fixture", "feedbackEnabled": enabled,
        "postTaskReview": false, "autoApprove": false
    }))
    .unwrap();
    (temp, runtime, config)
}

#[test]
fn feedback_settings_gate_new_graphs_and_every_revision_entrypoint() {
    let (_temp, mut runtime, config) = setup(false);
    let rejected = |result: Result<(), String>| {
        assert!(result.unwrap_err().contains("Enable Feedback in Settings"))
    };
    rejected(runtime.create(candidate(true), config.clone()));
    assert!(runtime.state.events.is_empty());
    runtime.create(candidate(false), config.clone()).unwrap();
    runtime.set_route("graph").unwrap();
    let count = runtime.state.events.len();
    rejected(runtime.edit_draft_graph(candidate(true), config.clone()));
    rejected(runtime.update_draft_graph(
        candidate(true),
        "probe".into(),
        PlanningSummary::default(),
    ));
    assert_eq!(runtime.state.events.len(), count);
    assert_eq!(runtime.state.mode.compile_view().graph, candidate(false));
    runtime.approve().unwrap();
    let count = runtime.state.events.len();
    rejected(runtime.revise_graph(candidate(true), PlanningSummary::default()));
    rejected(runtime.update_draft_graph(
        candidate(true),
        "probe".into(),
        PlanningSummary::default(),
    ));
    assert_eq!(runtime.state.events.len(), count);
    // Ordinary edits still work; the capability is not a blanket edit lock.
    let mut ordinary = candidate(false);
    ordinary.nodes[0].task = "Updated task".into();
    runtime
        .revise_graph(ordinary.clone(), PlanningSummary::default())
        .unwrap();
    assert_eq!(runtime.state.mode.compile_view().graph, ordinary);
}

#[test]
fn feedback_settings_saved_opt_out_applies_to_new_runs_without_mutating_existing_runs() {
    let (_temp, mut runtime, config) = setup(true);
    runtime.create(candidate(true), config.clone()).unwrap();
    let run_id = runtime.state.run_id.clone();
    let mut disabled = config.clone();
    disabled.feedback_enabled = false;
    disabled.post_task_review = true;
    disabled.isolated_workspaces_enabled = true;
    runtime.save_default_config(&disabled).unwrap();
    // A new Run uses the updated global setting and cannot add feedback routes.
    assert!(runtime
        .create(candidate(true), config.clone())
        .unwrap_err()
        .contains("Enable Feedback"));
    assert_eq!(runtime.state.run_id, run_id);
    assert_eq!(runtime.state.mode.compile_view().graph, candidate(true));
    // Editing the existing draft keeps its frozen Run opt-in even after global opt-out.
    let mut retargeted = candidate(true);
    retargeted.edges.last_mut().unwrap().to = "b".into();
    runtime
        .edit_draft_graph(retargeted.clone(), disabled)
        .unwrap();
    assert!(runtime.state.mode.compile_view().config.as_ref().unwrap().feedback_enabled);
    let replay = runtime.store.load(&run_id).unwrap();
    assert_eq!(replay.mode.compile_view().graph, retargeted);
    let saved = replay.mode.compile_view().config.clone().unwrap();
    assert!(!saved.post_task_review);
    assert!(!saved.isolated_workspaces_enabled);
    runtime.approve().unwrap();
    for expected in ["a", "b"] {
        let job = runtime.jobs().unwrap().remove(0);
        assert_eq!(job.execution.node, expected);
        runtime
            .finish(&job.execution, Ok((String::new(), "done".into())))
            .unwrap();
    }
    let reviewer = runtime.jobs().unwrap().remove(0);
    assert_eq!(reviewer.execution.node, "c");
    assert!(
        reviewer.feedback_source,
        "committed routes still execute after opt-out"
    );
}

#[test]
fn feedback_settings_revisions_respect_frozen_run_setting() {
    // A Run created with feedback enabled retains permission to remove/re-add even after global opt-out.
    let (_temp, mut runtime, mut config) = setup(true);
    runtime.create(candidate(true), config.clone()).unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    config.feedback_enabled = false;
    runtime.save_default_config(&config).unwrap();
    runtime
        .revise_graph(candidate(false), PlanningSummary::default())
        .unwrap();
    runtime
        .revise_graph(candidate(true), PlanningSummary::default())
        .unwrap();
    assert_eq!(
        runtime.store.load(&runtime.state.run_id).unwrap().mode.compile_view().graph,
        candidate(true)
    );

    // Conversely, a Run created with feedback disabled stays disabled even after global opt-in.
    let (_temp2, mut disabled_run, mut disabled_cfg) = setup(false);
    disabled_run
        .create(candidate(false), disabled_cfg.clone())
        .unwrap();
    disabled_run.set_route("graph").unwrap();
    disabled_run.approve().unwrap();
    disabled_cfg.feedback_enabled = true;
    disabled_run.save_default_config(&disabled_cfg).unwrap();
    assert!(disabled_run
        .revise_graph(candidate(true), PlanningSummary::default())
        .unwrap_err()
        .contains("Enable Feedback"));
}

fn feedback_enabled(runtime: &Runtime, fallback: bool) -> Result<bool, String> {
    let mut config: Config = serde_json::from_value(serde_json::json!({
        "repository": "", "model": "", "feedbackEnabled": fallback,
    })).unwrap();
    runtime.apply_graph_settings(&mut config)?;
    Ok(config.feedback_enabled)
}

#[test]
fn feedback_settings_only_absent_rows_may_use_the_initial_configuration() {
    let (temp, mut runtime, config) = setup(true);
    assert!(feedback_enabled(&runtime, true).unwrap());
    assert!(!feedback_enabled(&runtime, false).unwrap());
    for content in ["", "{", "{}"] {
        runtime.store.seed_settings(content);
        assert!(!feedback_enabled(&runtime, true).unwrap());
        assert!(runtime.create(candidate(true), config.clone())
            .unwrap_err().contains("Enable Feedback"));
        assert!(runtime.state.events.is_empty());
    }
    runtime.store.seed_settings(r#"{"repository":"","model":""}"#);
    assert!(
        !feedback_enabled(&runtime, true).unwrap(),
        "global settings without a Feedback preference default off"
    );
    rusqlite::Connection::open(temp.path().join("events.sqlite")).unwrap()
        .execute_batch("DROP TABLE settings").unwrap();
    assert!(feedback_enabled(&runtime, true).is_err(), "unreadable is not absent");
    assert!(runtime.save_default_config(&config).is_err());
}

#[test]
fn feedback_settings_concurrent_saves_never_reenable_a_stale_run() {
    let (temp, runtime, mut config) = setup(true);
    config.feedback_enabled = false;
    runtime.save_default_config(&config).unwrap();
    let writer = runtime.open_run("").unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let ready = barrier.clone();
    let thread = std::thread::spawn(move || {
        ready.wait();
        for index in 0..300 {
            config.model = format!("model/{index}");
            writer.save_default_config(&config).unwrap();
        }
    });
    barrier.wait();
    let reads: Vec<_> = (0..3000).map(|_| feedback_enabled(&runtime, true)).collect();
    thread.join().unwrap();
    assert!(
        reads.iter().all(|result| result == &Ok(false)),
        "readers must see only complete disabled settings: {:?}",
        reads.iter().find(|value| value != &&Ok(false))
    );
    let saved = runtime.store.settings().unwrap().unwrap().config;
    assert_eq!(saved.model, "model/299");
    assert!(!saved.feedback_enabled);
    assert!(!temp.path().join("config.json").exists());
}
