//! Hash the exact JSON before appending its checksum so ordinary reads can
//! validate the streamed projection without rebuilding a JSON tree.
use super::{images, Connection, Snapshot};
use crate::model::{DirectConfig, DirectState, RunEntry};
use crate::snapshot_view::{Checkpoint, CHECKPOINT_VERSION};
use git2::{ObjectType, Oid};

#[cfg(test)]
impl super::Store {
    /// For a disposable journal only. Force the real checkpoint encoder,
    /// validation and SQL suffix reader at every business-event boundary.
    pub(crate) fn check_replay_cuts(&self, live: &Snapshot, check: impl FnMut(usize, &Snapshot)) {
        self.check_replay_from(live, 0, check);
    }

    /// Sequence tests always need full replay, but only need to advance
    /// checkpoints from the previous operation through the new batch.
    pub(crate) fn check_replay_from(
        &self, live: &Snapshot, first_cut: usize, mut check: impl FnMut(usize, &Snapshot),
    ) {
        assert!(first_cut <= live.events.len());
        let run = &live.run_id;
        self.connection.execute("DELETE FROM checkpoints WHERE run_id=?1", [run]).unwrap();
        check(0, &self.load(run).unwrap());
        let mut prefix = Snapshot { run_id: run.clone(), ..Default::default() };
        for (index, event) in live.events.iter().enumerate() {
            crate::model::apply(&mut prefix, event);
            if index + 1 < first_cut {
                continue;
            }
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
    // The V1 config slot has two schemas. Select from the durable entry
    // before deserializing it, never by trying one shape after another.
    #[derive(serde::Deserialize)]
    struct Header {
        entry: RunEntry,
    }
    let header: Header = serde_json::from_str(&payload).map_err(invalid)?;
    let direct = matches!(header.entry, RunEntry::Direct { .. });
    let blobs = payload.contains(images::REF);
    if !direct && !blobs {
        return serde_json::from_str(&payload).map_err(invalid);
    }
    let mut value = serde_json::from_str::<serde_json::Value>(&payload).map_err(invalid)?;
    if blobs {
        images::restore(&mut value, source)?;
    }
    let opening = if direct {
        Some(serde_json::from_value::<DirectConfig>(value["config"].take()).map_err(invalid)?)
    } else {
        None
    };
    let mut state: Snapshot = serde_json::from_value(value).map_err(invalid)?;
    if let Some(config) = opening {
        if let Some(settings) = &state.model_config {
            settings.validate_direct_roles()?;
        }
        state.direct = Some(DirectState { config });
        // The V1 slot and plan are projections. Remove them from the
        // execution state, then check both against the opening's own data.
        let graph = std::mem::take(&mut state.graph);
        let plan = state.plan.take();
        if state.isolated_workspaces != Some(false)
            || graph != *state.projected_graph() || plan != *state.projected_plan()
            || state.nodes.len() != 1 || !state.nodes.contains_key("task")
            || state.planning.is_some() || state.planning_id.is_some()
            || state.review_graph.is_some() || state.preview_graph.is_some()
        {
            return Err("Inconsistent Direct checkpoint".into());
        }
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Config;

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
        let mut recovered = rt.open_run(&rt.state.run_id).unwrap();
        assert_eq!(recovered.state.phase, "running");
        assert_eq!(recovered.state.event_cursor(), rt.state.event_cursor());
        assert_eq!(recovered.store.load(&rt.state.run_id).unwrap().event_cursor(), rt.state.event_cursor());
        recovered.recover_on_startup().unwrap();
        assert!(recovered.state.paused && recovered.state.nodes["a"].continuation);
        assert_eq!(recovered.state.executions.len(), 1);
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
            state.entry = crate::model::RunEntry::Compile { approved };
            state.paused = paused;
            // Generate an otherwise correct payload through the normal writer.
            let (encoded, _) = encode(&state).unwrap();
            assert!(decode(encoded, None).is_err(), "{phase}");
        }
    }

    #[test]
    fn direct_config_is_identical_on_admission_full_replay_and_every_checkpoint_cut() {
        use crate::model::{DirectOrigin, EventKind, RoleModelConfig, RunModelConfig};
        use serde_json::{json, Value};
        let store = crate::store::Store::open(std::path::Path::new(":memory:")).unwrap();
        let configured = Config {
            repository: "source".into(),
            model: "mock/base".into(),
            thinking_level: "medium".into(),
            role_models: [
                ("planner".into(), RoleModelConfig { model: "mock/planner".into(), thinking_level: None }),
                ("nodeAgent".into(), RoleModelConfig { model: "mock/node".into(), thinking_level: Some("high".into()) }),
            ].into(),
            max_parallel: 7,
            max_feedback: 4,
            auto_approve: true,
            feedback_enabled: true,
            isolated_workspaces_enabled: true,
            post_task_review: true,
            ..Default::default()
        };
        let mut live = Snapshot { run_id: "direct-config".into(), ..Default::default() };
        let opening = DirectConfig::from(&configured);
        store.append(&mut live, EventKind::DirectOpened {
            goal: "work".into(), config: opening.clone(), origin: DirectOrigin::Standalone,
            literal_slash: false, images: None,
        }).unwrap();
        let override_models = |settings| EventKind::ConversationModelsUpdated {
            settings, nodes: vec!["task".into()],
        };
        let planner = RunModelConfig::from_config(&configured);
        assert!(store.append(&mut live, override_models(planner.clone())).is_err());
        assert_eq!(live.events.len(), 1);
        let mut models = planner.clone();
        models.role_models.remove("planner");
        models.model = "mock/updated".into();
        store.append(&mut live, override_models(models.clone())).unwrap();
        let check = |state: &Snapshot| {
            assert!(state.config.is_none());
            assert!(state.graph.nodes.is_empty() && state.graph.edges.is_empty());
            assert!(state.plan.is_none());
            assert_eq!(state.repository(), Some("source"));
            assert_eq!(json!(state.direct_config()), json!(opening));
            let execution = state.execution_config().unwrap();
            assert_eq!(execution.model, configured.model);
            assert_eq!(execution.node_agent_settings(), configured.node_agent_settings());
            assert!(!execution.role_models.contains_key("planner") && execution.environment.is_none());
            assert_eq!(state.effective_execution_config().unwrap().model, models.model);
            assert!(state.effective_config().is_none());
            assert_eq!(state.direct_node().unwrap().task, "work");
            assert_eq!(state.model_config.as_ref(), Some(&models));
            assert!(state.execution_admitted() && !state.approved());
        };
        check(&live);
        store.check_replay_cuts(&live, |_, replay| check(replay));

        let stored = |sql: &str| -> Value {
            let raw: String = store.connection.query_row(sql, [&live.run_id], |row| row.get(0)).unwrap();
            serde_json::from_str(&raw).unwrap()
        };
        let event = stored("SELECT payload FROM events WHERE run_id=?1 AND kind='direct_opened'");
        let checkpoint = stored("SELECT payload FROM checkpoints WHERE run_id=?1");
        assert_eq!(checkpoint["formatVersion"], 1);
        assert_eq!(checkpoint["graph"], json!({"nodes":[{"id":"task","task":"work"}],"edges":[]}));
        assert_eq!(checkpoint["plan"]["executionBatches"], json!([["task"]]));
        assert_eq!(event["config"], checkpoint["config"]);
        let direct = &checkpoint["config"];
        assert_eq!(direct["repository"], "source");
        assert_eq!(direct["model"], "mock/base");
        assert_eq!(direct["thinkingLevel"], "medium");
        assert_eq!(direct["roleModels"], json!({"nodeAgent": {"model": "mock/node", "thinkingLevel": "high"}}));
        for key in ["maxParallel", "maxFeedback", "feedbackEnabled", "autoApprove",
                    "postTaskReview", "isolatedWorkspacesEnabled", "environment"] {
            assert!(direct.get(key).is_none(), "Direct persisted {key}");
        }
        assert!(checkpoint["modelConfig"]["roleModels"].get("planner").is_none());

        // The same global preferences remain meaningful for Compile.
        let mut compile = Snapshot { run_id: "compile-config".into(), ..Default::default() };
        store.append(&mut compile, EventKind::Created {
            goal: "work".into(), config: configured.clone(), graph: crate::model::direct_graph("work"),
            planning: None, planning_id: None,
        }).unwrap();
        store.append(&mut compile, override_models(planner.clone())).unwrap();
        store.check_replay_cuts(&compile, |_, replay| {
            assert_eq!(json!(replay.config), json!(configured));
            assert_eq!(replay.model_config.as_ref(), Some(&planner));
            assert!(!replay.execution_admitted());
        });
    }

    #[test]
    fn direct_entry_cannot_authorize_a_substituted_graph_or_planner() {
        let mut state = Snapshot { run_id: "direct".into(), ..Default::default() };
        crate::model::apply(&mut state, &crate::model::Event {
            sequence: 1,
            timestamp: 1,
            kind: crate::model::EventKind::DirectOpened {
                goal: "work".into(),
                config: DirectConfig::default(),
                origin: crate::model::DirectOrigin::Standalone,
                literal_slash: false,
                images: None,
            },
        });
        let (valid, _) = encode(&state).unwrap();
        assert!(decode(valid.clone(), None).is_ok());
        let (prefix, _) = valid.rsplit_once(",\"checksum\":").unwrap();
        let tamper = |before: &str, after: &str| {
            let mut raw = prefix.replacen(before, after, 1);
            assert_ne!(raw, prefix);
            raw.push('}');
            let checksum = Oid::hash_object(ObjectType::Blob, raw.as_bytes()).unwrap();
            raw.pop();
            raw.push_str(&format!(",\"checksum\":\"{checksum}\"}}"));
            decode(raw, None).unwrap_err()
        };
        // Even a value equal to Config's default is out of schema on Direct.
        assert!(tamper("\"config\":{", "\"config\":{\"autoApprove\":true,").contains("autoApprove"));
        assert!(tamper("\"terminals\":[\"task\"]", "\"terminals\":[\"unapproved\"]")
            .contains("Inconsistent Direct checkpoint"));
        assert!(tamper(
            "\"nodes\":[{\"id\":\"task\"",
            "\"nodes\":[{\"id\":\"unapproved\",\"task\":\"extra\"},{\"id\":\"task\"",
        ).contains("Inconsistent Direct checkpoint"));
        let invalid = |state: &Snapshot| {
            let (encoded, _) = encode(state).unwrap();
            assert!(decode(encoded, None).unwrap_err().contains("Inconsistent Direct checkpoint"));
        };
        state.planning_id = Some("planner".into());
        invalid(&state);
        state.planning_id = None;
        state.isolated_workspaces = Some(true);
        invalid(&state);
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
