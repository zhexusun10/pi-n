use pi_n::{model::*, store::Store};
use rusqlite::{params, Connection};
use serde_json::json;
use tempfile::TempDir;

#[test]
fn nodes_roundtrip_optional_boolean_workspace_choice() {
    let value = json!({ "id": "review", "task": "Review name stays literal" });
    let node: Node = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(node.id, "review");
    assert_eq!(node.isolated_workspace, None);
    assert_eq!(serde_json::to_value(node).unwrap(), value);
    for isolated in [false, true] {
        let mut planned = value.clone();
        planned["isolatedWorkspace"] = json!(isolated);
        let node: Node = serde_json::from_value(planned.clone()).unwrap();
        assert_eq!(node.isolated_workspace, Some(isolated));
        assert_eq!(serde_json::to_value(node).unwrap(), planned);
    }
    for invalid in [
        json!({ "name": "review", "task": "Review" }),
        json!({ "id": "review", "name": "review", "task": "Review" }),
        json!({ "id": "review", "task": "Review", "feedback": true }),
        json!({ "id": "review", "task": "Review", "isolatedWorkspace": "false" }),
        json!({ "id": "review", "task": "Review", "isolatedWorkspace": null }),
    ] {
        assert!(serde_json::from_value::<Node>(invalid).is_err());
    }
}

#[test]
fn edges_roundtrip_with_only_endpoints_and_feedback() {
    for feedback in [false, true] {
        let value = json!({ "from": "review", "to": "owner", "feedback": feedback });
        let edge: Edge = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(edge.from, "review");
        assert_eq!(edge.to, "owner");
        assert_eq!(edge.feedback, feedback);
        assert_eq!(serde_json::to_value(edge).unwrap(), value);
    }
}

#[test]
fn edges_reject_retired_and_unknown_fields_and_missing_required_fields() {
    let canonical = json!({ "from": "review", "to": "owner", "feedback": true });
    for field in ["relation", "unexpected"] {
        for value in [json!("description"), json!(null)] {
            let mut invalid = canonical.clone();
            invalid[field] = value;
            assert!(serde_json::from_value::<Edge>(invalid).is_err());
        }
    }
    for field in ["from", "to", "feedback"] {
        let mut missing = canonical.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<Edge>(missing).is_err());
    }
}

#[test]
fn graph_records_require_named_fields_at_every_depth() {
    use serde::Deserialize as _;
    let a = json!({"id":"a","task":"first"});
    let b = json!({"id":"b","task":"second"});
    for invalid in [
        json!([[a], []]),
        json!({"nodes":[["a","first",true]],"edges":[]}),
        json!({"nodes":[a,b],"edges":[["a","b",false]]}),
    ] {
        let raw = invalid.to_string();
        assert!(Graph::deserialize(&mut serde_json::Deserializer::from_str(&raw)).is_err(), "{raw}");
        assert!(serde_json::from_str::<Graph>(&raw).is_err(), "{raw}");
        assert!(serde_json::from_value::<Graph>(invalid).is_err(), "{raw}");
    }
}

#[test]
fn graph_edits_distinguish_omitted_fields_from_invalid_instructions() {
    use pi_n::compiler::GraphPatch;

    for invalid in [
        json!([[], []]),
        json!({"nodes":[["a","new",true,false]]}),
        json!({"nodes":[{"id":"a","task":null}]}),
        json!({"nodes":[{"id":"a","isolatedWorkspace":null}]}),
        json!({"edges":[{"from":"a","to":"b","feedback":null}]}),
        json!({"edges":[{"from":"a","to":"b","delet":true}]}),
        json!({"nodes":[{"id":"a","task":"A"}],"edge":[]}),
    ] {
        assert!(serde_json::from_value::<GraphPatch>(invalid.clone()).is_err(), "{invalid}");
    }
    let patch: GraphPatch = serde_json::from_value(json!({
        "nodes":[{"id":"a","isolatedWorkspace":false}], "edges":[{"from":"a","to":"b"}]
    })).unwrap();
    assert_eq!(patch.nodes[0].isolated_workspace, Some(false));
    assert_eq!(patch.nodes[0].task, None);
    assert_eq!(patch.edges[0].feedback, None);
    let encoded = serde_json::to_value(&patch).unwrap();
    assert_eq!(serde_json::from_value::<GraphPatch>(encoded).unwrap(), patch);
}

#[test]
fn compiler_cli_rejects_malformed_protection_instead_of_dropping_it() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let compile = |request: serde_json::Value| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_pi-n"))
            .arg("--compile")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn().unwrap();
        child.stdin.take().unwrap().write_all(request.to_string().as_bytes()).unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success());
        serde_json::from_slice::<serde_json::Value>(&result.stdout).unwrap()
    };
    let graph = json!({"nodes":[], "edges":[]});
    for protection in [json!("owner"), json!([42]), json!(null)] {
        let response = compile(json!({"graph": graph, "unremovableNodes": protection}));
        assert_eq!(response["diagnostics"][0]["code"], "E000", "{response}");
        assert!(response.get("plan").is_none());
    }
    let removed = compile(json!({"graph":graph, "unremovableNodes":["owner"]}));
    assert_eq!(removed["diagnostics"][0]["code"], "E210");
    assert!(compile(json!({"graph":graph}))["plan"].is_object());
}

#[test]
fn unsupported_graph_event_fails_replay_without_rewriting_history() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("events.sqlite");
    let store = Store::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "unsupported-graph".into(),
        ..Default::default()
    };
    store.append(&mut state, EventKind::Created {
        goal: String::new(),
        graph: Graph::default(),
        config: serde_json::from_value(json!({"repository":"/repo","model":"test","maxParallel":1})).unwrap(),
        planning_id: None,
        planning: None,
    }).unwrap();

    let db = Connection::open(&path).unwrap();
    let payload = || db.query_row(
        "SELECT payload FROM events WHERE run_id=?1",
        [&state.run_id], |row| row.get::<_, String>(0),
    ).unwrap();
    let mut event: serde_json::Value = serde_json::from_str(&payload()).unwrap();
    event["graph"]["nodes"] = json!([["worker","task",true]]);
    let malformed = event.to_string();
    db.execute("UPDATE events SET payload=?1 WHERE run_id=?2", params![malformed, state.run_id]).unwrap();

    let error = store.load(&state.run_id).unwrap_err();
    assert!(error.contains("Unsupported persisted event"), "{error}");
    assert_eq!(payload(), malformed);
}

#[test]
fn graph_ids_roundtrip_through_events_and_checkpoints() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("events.sqlite");
    let mut store = Store::open(&path).unwrap();
    let mut state = Snapshot {
        run_id: "graph-ids".into(),
        ..Default::default()
    };
    let graph = Graph {
        nodes: [
            "owner",
            "review",
            "__proto__",
            "constructor",
            "toString",
            "merger:publication",
            "merge:join",
            "阶段",
        ]
        .into_iter()
        .map(|id| Node {
            isolated_workspace: None,
            id: id.into(),
            task: id.into(),
        })
        .collect(),
        edges: vec![
            Edge {
                from: "owner".into(),
                to: "review".into(),
                feedback: false,
            },
            Edge {
                from: "review".into(),
                to: "owner".into(),
                feedback: true,
            },
        ],
    };
    let config: Config = serde_json::from_value(json!({
        "repository": "/repo", "model": "test", "maxParallel": 1
    }))
    .unwrap();
    for kind in [
        EventKind::Created {
            goal: String::new(),
            graph: graph.clone(),
            config: config.clone(),
            planning_id: None,
            planning: None,
        },
        EventKind::DraftEdited {
            graph: graph.clone(),
            config,
            invalidated: Some(vec![]),
        },
        EventKind::GraphRevised {
            graph: Some(graph.clone()),
            planning_id: "revision".into(),
            planning: PlanningSummary {
                planning_id: "revision".into(),
                ..Default::default()
            },
            invalidated: vec![],
            source_head: None,
        },
    ] {
        store.append(&mut state, kind).unwrap();
    }
    let expected_events = serde_json::to_value(&state.events).unwrap();
    let db = Connection::open(&path).unwrap();
    for use_checkpoint in [false, true] {
        if use_checkpoint {
            // Take the exact bytes produced by the current writer. Editing
            // a covered event below intentionally invalidates the checkpoint.
            let sequence = state.events.last().unwrap().sequence;
            store.append_batch(&mut state, vec![EventKind::ConversationRenamed {
                title: "checkpoint".into(),
            }; 128]).unwrap();
            let (through, payload): (i64, String) = db.query_row(
                "SELECT sequence,payload FROM checkpoints WHERE run_id=?1",
                [&state.run_id], |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            let checkpoint: serde_json::Value = serde_json::from_str(&payload).unwrap();
            assert_eq!(checkpoint["graph"]["nodes"][0]["id"], "owner");
            assert!(checkpoint["graph"]["nodes"][0].get("name").is_none());
            let mut covered_event: serde_json::Value = db
                .query_row(
                    "SELECT payload FROM events WHERE run_id=?1 AND sequence=?2",
                    params![state.run_id, sequence],
                    |row| row.get::<_, String>(0),
                )
                .map(|payload| serde_json::from_str(&payload).unwrap())
                .unwrap();
            covered_event["graph"]["nodes"][0]["id"] = json!("event-only");
            db.execute(
                "UPDATE events SET payload=?1 WHERE run_id=?2 AND sequence=?3",
                params![covered_event.to_string(), state.run_id, sequence],
            )
            .unwrap();
            // Install the distinguishable projection after preparing the history:
            // an event repair intentionally invalidates an existing checkpoint.
            db.execute(
                "INSERT INTO checkpoints(run_id,sequence,payload) VALUES(?1,?2,?3)",
                params![state.run_id, through, payload],
            )
            .unwrap();
        }
        let loaded = store.load(&state.run_id).unwrap();
        assert_eq!(loaded.mode.compile_view().graph, graph, "checkpoint={use_checkpoint}");
        if use_checkpoint {
            assert_eq!(
                serde_json::to_value(&loaded.events[2]).unwrap()["graph"]["nodes"][0]
                    ["id"],
                "event-only",
                "covered events remain available as history",
            );
        } else {
            assert_eq!(
                serde_json::to_value(&loaded.events).unwrap(),
                expected_events
            );
        }
        assert_eq!(
            loaded.mode.compile_view().plan.as_ref().unwrap().execution_batches,
            state.mode.compile_view().plan.as_ref().unwrap().execution_batches
        );
    }
}
