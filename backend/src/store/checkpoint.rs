//! Checkpoints are disposable. Hash the exact JSON before appending the
//! checksum, so loading a streamed projection need not rebuild a JSON tree.
use super::{images, Connection, Snapshot};
use crate::snapshot_view::Checkpoint;
use git2::{ObjectType, Oid};

pub(super) fn encode(state: &Snapshot) -> Option<(String, images::Blobs)> {
    // History and transcripts live in their own tables. Only the attachment
    // slots on nodes require a mutable JSON tree, even for a long conversation.
    let has_images = state.nodes.values().any(|node| {
        node.instruction_images.is_some()
            || node
                .pending_messages
                .iter()
                .chain(&node.feedback_claims)
                .any(|message| message.images.is_some())
            || node
                .feedback_continuation
                .as_ref()
                .is_some_and(|c| c.images.is_some())
    });
    let (mut payload, blobs) = if has_images {
        let mut nodes = serde_json::json!({"nodes": state.nodes});
        let blobs = images::Blobs::extract(&mut nodes).ok()?;
        let view = Checkpoint {
            state,
            nodes: &nodes["nodes"],
        };
        (serde_json::to_string(&view).ok()?, blobs)
    } else {
        let view = Checkpoint {
            state,
            nodes: &state.nodes,
        };
        (serde_json::to_string(&view).ok()?, images::Blobs::default())
    };
    let checksum = Oid::hash_object(ObjectType::Blob, payload.as_bytes()).ok()?;
    if payload.pop()? != '}' {
        return None;
    }
    payload.push_str(&format!(",\"checksum\":\"{checksum}\"}}"));
    Some((payload, blobs))
}

pub(super) fn decode(mut payload: String, source: Option<(&Connection, &str)>) -> Option<Snapshot> {
    let compatible = |state: Snapshot, version: u64, indexed: bool| {
        if version == 1 {
            // Old editors could clear a DAG and refill it without workspace
            // choices. Only the creation and edit history can distinguish
            // that draft from a legacy batch before its first dispatch.
            if state.planner_workspaces()
                || (state.graph.nodes.is_empty() && state.plan_type.as_deref() == Some("graph"))
                || (!indexed
                    && state.plan_type.as_deref() != Some("serial")
                    && state.executions.is_empty()
                    && state.private_batch.is_empty())
            {
                return None;
            }
            // Old batch checkpoints also predate the standalone turn index.
            // Only a second execution of a node can be a follow-up. Replay
            // its Started event so retries preserve the original turn.
            if !indexed
                && state.standalone_execution_ids.is_empty()
                && state.plan_type.as_deref() != Some("serial")
            {
                let mut seen = std::collections::HashSet::new();
                if state
                    .executions
                    .iter()
                    .any(|e| !seen.insert(e.node.as_str()))
                {
                    return None;
                }
            }
        }
        Some(state)
    };
    // Streamed writers append the checksum last. Older tools may instead have
    // inserted it into a sorted JSON map; keep their canonical verification.
    let tail = payload
        .strip_suffix("\"}")
        .and_then(|s| s.rsplit_once(",\"checksum\":\""))
        .filter(|(_, checksum)| checksum.len() == 40);
    let mut value = if let Some((prefix, checksum)) = tail {
        let len = prefix.len();
        let expected = Oid::from_str(checksum).ok()?;
        payload.truncate(len);
        payload.push('}');
        if Oid::hash_object(ObjectType::Blob, payload.as_bytes()).ok()? != expected {
            return None;
        }
        if !payload.contains(images::REF) {
            if payload.starts_with("{\"formatVersion\":3,") {
                return serde_json::from_str(&payload).ok();
            }
            // v2 did not retain ordinary claims or reversible rechecks.
            if payload.starts_with("{\"formatVersion\":2,") {
                return None;
            }
            if payload.starts_with("{\"formatVersion\":1,") {
                let indexed =
                    payload.starts_with("{\"formatVersion\":1,\"standaloneExecutionIds\":");
                return compatible(serde_json::from_str(&payload).ok()?, 1, indexed);
            }
        }
        serde_json::from_str::<serde_json::Value>(&payload).ok()?
    } else {
        let mut value = serde_json::from_str::<serde_json::Value>(&payload).ok()?;
        let checksum = value.as_object_mut()?.remove("checksum")?;
        let bytes = serde_json::to_vec(&value).ok()?;
        let expected = Oid::hash_object(ObjectType::Blob, &bytes).ok()?;
        if checksum.as_str()? != expected.to_string() {
            return None;
        }
        value
    };
    let version = value["formatVersion"].as_u64()?;
    if !matches!(version, 1 | 3) {
        return None;
    }
    images::restore(&mut value, source).ok()?;
    let indexed = value.get("standaloneExecutionIds").is_some();
    compatible(serde_json::from_value(value).ok()?, version, indexed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_checkpoint_after_refilling_a_draft_matches_full_replay() {
        use crate::model::{Config, EventKind, Graph};

        let mut store = super::super::Store::open(std::path::Path::new(":memory:")).unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": "source", "model": "test/model"
        }))
        .unwrap();
        let unmarked: Graph = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"a","task":"work"}], "edges": []
        }))
        .unwrap();
        for (marked, batch) in [
            (false, None),
            (true, None),
            (true, Some(false)),
            (true, Some(true)),
        ] {
            let dag = marked && batch.is_none();
            let mut state = Snapshot {
                run_id: format!("draft-{marked}-{batch:?}"),
                ..Default::default()
            };
            let mut original = unmarked.clone();
            original.nodes[0].isolated_workspace = marked.then_some(true);
            let mut events = vec![EventKind::Created {
                goal: String::new(),
                graph: original,
                config: config.clone(),
                planning_id: None,
                planning: None,
            }];
            // Older draft editors dropped the per-node choice after clearing
            // the graph. The refilled draft was consequently saved as v1.
            for graph in [Graph::default(), unmarked.clone()] {
                events.push(EventKind::DraftEdited {
                    graph,
                    config: config.clone(),
                    invalidated: Some(vec![]),
                });
            }
            if let Some(isolated) = batch {
                events.push(EventKind::Approved {
                    base: String::new(),
                });
                if isolated {
                    events.push(EventKind::PrivateBatchSelected {
                        nodes: vec!["a".into()],
                    });
                }
                events.push(EventKind::ExecutionBatchStarted {
                    nodes: vec!["a".into()],
                    isolated,
                    resumed: false,
                });
            }
            store.append_batch(&mut state, events).unwrap();
            let id = &state.run_id;
            let sequence = state.events.last().unwrap().sequence;
            let loaded = store.load(id).unwrap();
            assert_eq!(loaded.planner_workspaces(), dag);
            assert_eq!(loaded.isolated_workspaces, batch);
            assert_eq!(!loaded.private_batch.is_empty(), batch == Some(true));
            let browser = crate::snapshot_view::snapshot_metadata(&loaded).unwrap();
            assert_eq!(
                browser["graph"]["nodes"][0]["isolatedWorkspace"].as_bool(),
                dag.then_some(false)
            );
            assert!(!loaded.graph.planner_workspaces());
            let mut legacy = state.clone();
            legacy.dependency_scheduling = false;
            let mut payload = crate::snapshot_view::checkpoint_projection(&legacy);
            payload
                .as_object_mut()
                .unwrap()
                .remove("standaloneExecutionIds");
            let checksum =
                Oid::hash_object(ObjectType::Blob, payload.to_string().as_bytes()).unwrap();
            payload["checksum"] = checksum.to_string().into();
            store
                .connection
                .execute(
                    "INSERT OR REPLACE INTO checkpoints VALUES(?1,?2,?3)",
                    rusqlite::params![id, sequence, payload.to_string()],
                )
                .unwrap();
            assert_eq!(store.load(id).unwrap().planner_workspaces(), dag);
            assert_eq!(
                store.load_for_retention(id).unwrap().0.planner_workspaces(),
                dag
            );
            if batch == Some(true) {
                assert!(store.load_valid_checkpoint(id).is_some());
            }
        }
    }

    #[test]
    fn legacy_batch_checkpoint_replays_a_standalone_turn_before_retry() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("source");
        std::fs::create_dir(&repo).unwrap();
        let mut rt = crate::runtime::Runtime::open(&temp.path().join("data")).unwrap();
        let graph = serde_json::from_value(serde_json::json!({
            "nodes": [{"id": "a", "task": "work"}], "edges": []
        }))
        .unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "test/model"
        }))
        .unwrap();
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        let initial = rt.jobs().unwrap().remove(0);
        rt.finish(&initial.execution, Ok((String::new(), "done".into())))
            .unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        rt.intervene("a", "Explain this").unwrap();
        let question = rt.jobs().unwrap().remove(0);
        let sequence = rt.state.events.last().unwrap().sequence;
        let mut state = rt.state.clone();
        assert!(state
            .standalone_execution_ids
            .remove(&question.execution.id));
        let (current, _) = encode(&state).unwrap();
        // A recorded empty index is authoritative even when a node ran twice.
        assert!(decode(current.clone(), None).is_some());
        let (prefix, _) = current.rsplit_once(",\"checksum\":").unwrap();
        let mut old = prefix.replace(",\"standaloneExecutionIds\":[]", "");
        old.push('}');
        let checksum = Oid::hash_object(ObjectType::Blob, old.as_bytes()).unwrap();
        old.pop();
        old.push_str(&format!(",\"checksum\":\"{checksum}\"}}"));
        rt.finish(&question.execution, Err("transient".into()))
            .unwrap();
        rt.store
            .connection
            .execute(
                "INSERT OR REPLACE INTO checkpoints VALUES(?1,?2,?3)",
                rusqlite::params![state.run_id, sequence, old],
            )
            .unwrap();
        let mut reopened = rt.open_run(&state.run_id).unwrap();
        assert!(reopened.state.is_standalone(&question.execution));
        reopened.resume_node("a").unwrap();
        assert!(reopened.state.nodes["a"].source_direct_recovery);
    }

    #[test]
    fn queued_graph_retry_in_a_stale_checkpoint_recovers_the_scheduling_phase() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("source");
        std::fs::create_dir(&repo).unwrap();
        let mut rt = crate::runtime::Runtime::open(&temp.path().join("data")).unwrap();
        let graph = serde_json::from_value(serde_json::json!({
            "nodes": [{"id": "a", "task": "work", "isolatedWorkspace": false}], "edges": []
        }))
        .unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "test/model"
        }))
        .unwrap();
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        let first = rt.jobs().unwrap().remove(0);
        rt.finish(&first.execution, Err("provider failure".into()))
            .unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        rt.resume_node("a").unwrap();
        let mut old = rt.state.clone();
        old.phase = "needs_attention".into();
        rt.store.save_checkpoint(&old, false);
        assert_eq!(rt.store.load(&old.run_id).unwrap().phase, "running");
        let recovered = rt.open_run(&old.run_id).unwrap();
        assert!(recovered.state.paused && recovered.state.nodes["a"].continuation);
    }

    #[test]
    fn old_dag_checkpoints_require_replay_but_batch_checkpoints_still_load() {
        let mut state = Snapshot::default();
        state.graph.nodes.push(crate::model::Node {
            id: "task".into(),
            task: "task".into(),
            isolated_workspace: None,
        });
        let (batch, _) = encode(&state).unwrap();
        assert!(decode(batch, None).is_some());
        state.graph.nodes[0].isolated_workspace = Some(false);
        let (dag, _) = encode(&state).unwrap();
        assert!(decode(dag.clone(), None).is_some());

        let (prefix, _) = dag.rsplit_once(",\"checksum\":").unwrap();
        for version in [1, 2] {
            let mut old = prefix
                .replace(",\"dependencyScheduling\":true", "")
                .replacen(
                    "\"formatVersion\":3",
                    &format!("\"formatVersion\":{version}"),
                    1,
                );
            old.push('}');
            let checksum = Oid::hash_object(ObjectType::Blob, old.as_bytes()).unwrap();
            old.pop();
            old.push_str(&format!(",\"checksum\":\"{checksum}\"}}"));
            assert!(decode(old, None).is_none());
        }

        state.dependency_scheduling = true;
        state.graph.nodes.clear();
        let (empty, _) = encode(&state).unwrap();
        assert!(decode(empty, None).unwrap().planner_workspaces());
    }

    #[test]
    fn contradictory_run_authority_invalidates_even_a_well_formed_checkpoint() {
        for (phase, approved, paused) in [
            ("awaiting_approval", true, false),
            ("rejected", true, false),
            ("running", true, true),
            ("paused", true, false),
            ("publication_failed", true, false),
            ("publishing", true, true),
        ] {
            let mut state = Snapshot {
                run_id: "inconsistent".into(),
                ..Default::default()
            };
            state.phase = phase.into();
            state.approved = approved;
            state.paused = paused;
            // Generate an otherwise correct payload through the normal writer.
            let (encoded, _) = encode(&state).unwrap();
            assert!(decode(encoded, None).is_none(), "{phase}");
        }
    }

    #[test]
    fn streamed_checkpoint_and_legacy_sorted_checksum_both_require_valid_bytes() {
        let state = Snapshot {
            run_id: "streamed".into(),
            title: Some("formatVersion, 中文".into()),
            ..Default::default()
        };
        let (streamed, _) = encode(&state).unwrap();
        let mut legacy = crate::snapshot_view::checkpoint_projection(&state);
        let canonical = serde_json::to_string(&legacy).unwrap();
        let digest = Oid::hash_object(ObjectType::Blob, canonical.as_bytes()).unwrap();
        let mut appended = canonical;
        appended.pop();
        appended.push_str(&format!(",\"checksum\":\"{digest}\"}}"));
        legacy["checksum"] = serde_json::json!(digest.to_string());
        for payload in [streamed, appended, legacy.to_string()] {
            let restored = decode(payload.clone(), None).unwrap();
            assert_eq!(restored.run_id, state.run_id);
            assert_eq!(restored.title, state.title);
            assert!(decode(payload.replace("streamed", "broken"), None).is_none());
        }
    }
}
