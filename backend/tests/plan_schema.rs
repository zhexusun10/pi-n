use pi_n::{
    compiler::compile,
    model::{Config, Edge, EventKind, Graph, Node, Plan, Snapshot},
    snapshot_view::snapshot_metadata,
    store::Store,
};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;

fn graph() -> Graph {
    Graph {
        nodes: ["build", "review", "independent"]
            .into_iter()
            .map(|name| Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            })
            .collect(),
        edges: vec![Edge {
            from: "build".into(),
            to: "review".into(),
            feedback: false,
        }],
    }
}

#[test]
fn plan_uses_root_nodes_and_rejects_retired_roots() {
    let plan = compile(&graph(), true).unwrap();
    assert_eq!(plan.root_nodes, vec!["build", "independent"]);
    let canonical = serde_json::to_value(&plan).unwrap();
    assert_eq!(canonical["rootNodes"], json!(["build", "independent"]));
    assert!(canonical.get("roots").is_none());

    let mut legacy = canonical.clone();
    let fields = legacy.as_object_mut().unwrap();
    let roots = fields.remove("rootNodes").unwrap();
    fields.insert("roots".into(), roots);
    assert!(serde_json::from_value::<Plan>(legacy).is_err());
    let mut mixed = canonical.clone();
    mixed["roots"] = json!(["build"]);
    assert!(serde_json::from_value::<Plan>(mixed).is_err());
    let restored: Plan = serde_json::from_value(canonical.clone()).unwrap();
    assert_eq!(serde_json::to_value(restored).unwrap(), canonical);
    assert!(serde_json::from_value::<Plan>(json!({
        "executionBatches": [], "terminals": [], "warnings": []
    }))
    .is_err());
}

#[test]
fn checkpoint_with_root_nodes_loads_without_rewriting_events() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("events.sqlite");
    let mut store = Store::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "current-plan".into(),
        ..Default::default()
    };
    let config: Config = serde_json::from_value(json!({
        "repository": "/repo", "model": "test", "maxParallel": 1
    }))
    .unwrap();
    store
        .append(
            &mut state,
            EventKind::Created {
                goal: String::new(),
                graph: graph(),
                config,
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();

    // A distinguishable projection proves that load uses the real writer's
    // checkpoint rather than silently replaying the journal.
    state.mode.compile_mut().base = "loaded-from-checkpoint".into();
    store.append_batch(&mut state, vec![EventKind::ConversationRenamed {
        title: "current".into(),
    }; 128]).unwrap();
    let db = Connection::open(&path).unwrap();
    let event_before: String = db
        .query_row(
            "SELECT payload FROM events WHERE run_id=?1",
            [&state.run_id],
            |row| row.get(0),
        )
        .unwrap();
    let loaded = store.load(&state.run_id).unwrap();
    assert_eq!(
        loaded.mode.compile_view().base, "loaded-from-checkpoint",
        "must load the checkpoint rather than silently replaying"
    );
    assert_eq!(
        loaded.mode.compile_view().plan.as_ref().unwrap().root_nodes,
        vec!["build", "independent"]
    );
    let metadata = snapshot_metadata(&loaded).unwrap();
    assert_eq!(
        metadata["plan"]["rootNodes"],
        json!(["build", "independent"])
    );
    assert!(metadata["plan"].get("roots").is_none());
    let event_after: String = db
        .query_row(
            "SELECT payload FROM events WHERE run_id=?1",
            [&state.run_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        event_after, event_before,
        "reads must not rewrite business events"
    );
}
