//! Hash the exact JSON before appending its checksum so ordinary reads can
//! validate the streamed projection without rebuilding a JSON tree.
use super::{images, Connection, Snapshot};
use crate::snapshot_view::{Checkpoint, CHECKPOINT_VERSION};
use git2::{ObjectType, Oid};

#[cfg(test)]
impl super::Store {
    /// For a disposable journal only. Force the real checkpoint encoder,
    /// validation and SQL suffix reader at every business-event boundary.
    pub(crate) fn check_replay_cuts(&self, live: &Snapshot, mut check: impl FnMut(usize, &Snapshot)) {
        let run = &live.run_id;
        self.connection.execute("DELETE FROM checkpoints WHERE run_id=?1", [run]).unwrap();
        check(0, &self.load(run).unwrap());
        let mut prefix = Snapshot { run_id: run.clone(), ..Default::default() };
        for (index, event) in live.events.iter().enumerate() {
            crate::model::apply(&mut prefix, event);
            self.save_checkpoint(&prefix, false);
            // A rejected checkpoint would silently test full replay instead.
            assert_eq!(self.load_valid_checkpoint(run).unwrap().unwrap().0, event.sequence);
            check(index + 1, &self.load(run).unwrap());
        }
    }
}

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

pub(super) fn decode(mut payload: String, source: Option<(&Connection, &str)>) -> Result<Snapshot, String> {
    let version = payload.strip_prefix("{\"formatVersion\":")
        .and_then(|s| s.split_once(','))
        .and_then(|(version, _)| version.parse::<u32>().ok())
        .ok_or("Unsupported checkpoint layout")?;
    if version != CHECKPOINT_VERSION {
        return Err(format!("Unsupported checkpoint format {version}; expected {CHECKPOINT_VERSION}"));
    }
    let (prefix, checksum) = payload.strip_suffix("\"}")
        .and_then(|s| s.rsplit_once(",\"checksum\":\""))
        .filter(|(_, checksum)| checksum.len() == 40)
        .ok_or("Invalid checkpoint checksum field")?;
    let expected = Oid::from_str(checksum).map_err(|e| e.to_string())?;
    payload.truncate(prefix.len());
    payload.push('}');
    if Oid::hash_object(ObjectType::Blob, payload.as_bytes()).map_err(|e| e.to_string())? != expected {
        return Err("Checkpoint checksum mismatch".into());
    }
    let invalid = |error| format!("Unsupported checkpoint data: {error}");
    if !payload.contains(images::REF) {
        return serde_json::from_str(&payload).map_err(invalid);
    }
    let mut value = serde_json::from_str::<serde_json::Value>(&payload).map_err(invalid)?;
    images::restore(&mut value, source)?;
    serde_json::from_value(value).map_err(invalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_graph_retry_preserves_the_scheduling_phase() {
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
        rt.store.save_checkpoint(&rt.state, false);
        assert_eq!(rt.store.load(&rt.state.run_id).unwrap().phase, "running");
        let recovered = rt.open_run(&rt.state.run_id).unwrap();
        assert!(recovered.state.paused && recovered.state.nodes["a"].continuation);
    }

    #[test]
    fn only_current_checkpoint_version_is_accepted_even_with_valid_checksum() {
        let (current, _) = encode(&Snapshot::default()).unwrap();
        assert!(decode(current.clone(), None).is_ok());
        let (prefix, _) = current.rsplit_once(",\"checksum\":").unwrap();
        for version in [0, CHECKPOINT_VERSION + 1, 999] {
            let mut old = prefix.replacen(
                &format!("\"formatVersion\":{CHECKPOINT_VERSION}"),
                &format!("\"formatVersion\":{version}"),
                1,
            );
            old.push('}');
            let checksum = Oid::hash_object(ObjectType::Blob, old.as_bytes()).unwrap();
            old.pop();
            old.push_str(&format!(",\"checksum\":\"{checksum}\"}}"));
            assert!(decode(old, None).unwrap_err().contains("Unsupported checkpoint format"));
        }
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
            assert!(decode(encoded, None).is_err(), "{phase}");
        }
    }

    #[test]
    fn only_valid_streamed_checkpoints_load() {
        let state = Snapshot {
            run_id: "streamed".into(),
            title: Some("formatVersion, 中文".into()),
            ..Default::default()
        };
        let (streamed, _) = encode(&state).unwrap();
        let mut legacy = crate::snapshot_view::checkpoint_projection(&state);
        let canonical = serde_json::to_string(&legacy).unwrap();
        let digest = Oid::hash_object(ObjectType::Blob, canonical.as_bytes()).unwrap();
        legacy["checksum"] = serde_json::json!(digest.to_string());
        assert!(decode(legacy.to_string(), None).is_err());
        let restored = decode(streamed.clone(), None).unwrap();
        assert_eq!(restored.run_id, state.run_id);
        assert_eq!(restored.title, state.title);
        assert!(decode(streamed.replace("streamed", "broken"), None).is_err());
    }
}
