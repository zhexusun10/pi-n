use super::*;
use crate::{
    model::{Config, EventKind, Execution, Graph},
    store::Store,
};

struct Fixture {
    path: PathBuf,
    store: Store,
    _directory: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        Self {
            path,
            store,
            _directory: directory,
        }
    }
    fn create(&self, id: &str, repository: &str, title: &str) -> Snapshot {
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": repository, "model": "test/model", "maxParallel": 1
        }))
        .unwrap();
        let mut state = Snapshot {
            run_id: id.into(),
            ..Default::default()
        };
        self.store
            .append(
                &mut state,
                EventKind::Created {
                    goal: title.into(),
                    graph: Graph::default(),
                    config,
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
        state
    }
    fn summaries(&self) -> Vec<ConversationSummary> {
        conversation_summaries(&self.path).unwrap().conversations
    }
    fn check(&self, state: &Snapshot) {
        let summaries = self.summaries();
        let summary = summaries
            .iter()
            .find(|summary| summary.run_id == state.run_id)
            .unwrap();
        let loaded = self.store.load(&state.run_id).unwrap();
        assert_eq!(summary.phase, loaded.phase);
        assert_eq!(summary.plan_type.as_deref(), loaded.plan_type());
        assert_eq!(summary.live, loaded.turn_live(loaded.activity_facts()));
        let expected_title = loaded
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or(&loaded.original_goal);
        assert_eq!(summary.title, expected_title);
        assert_eq!(summary.repository, loaded.repository().unwrap());
        let active = loaded
            .executions
            .iter()
            .chain(&loaded.mode.compile_view().mergers)
            .any(|e| e.status == "running")
            || loaded.nodes.values().any(|n| n.status == "running")
            || loaded
                .mode.compile_view().published.execution
                .as_ref()
                .is_some_and(|e| e.status == "running");
        assert_eq!(summary.has_active_executions, active);
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        forget_catalog(&self.path);
    }
}

fn execution(id: &str, node: &str) -> Execution {
    serde_json::from_value(serde_json::json!({
        "id": id, "node": node, "revision": 1, "attempt": 1, "sessionId": id,
        "worktree": "/repo", "before": "base", "after": null, "status": "running", "startedAt": 1,
        "completedAt": null
    }))
    .unwrap()
}

#[test]
fn sidebar_cache_ages_unchanged_runs_and_preserves_live_planner_revisions() {
    let fixture = Fixture::new();
    let mut state = fixture.create("revision", "/repo", "revise");
    let phase = state.phase.clone();
    let mut planning = crate::model::PlanningSummary {
        planning_id: "revision-turn".into(), status: Some("running".into()), ..Default::default()
    };
    fixture.store.append(&mut state, EventKind::PlannerWorkspaceSelected { planning: planning.clone() }).unwrap();
    for i in 0..(RECENT_STATES + 4) {
        fixture.create(&format!("idle-{i}"), "/repo", "idle");
        fixture.summaries();
    }
    let summaries = fixture.summaries();
    let revision = summaries.iter().find(|s| s.run_id == "revision").unwrap();
    assert_eq!(revision.phase, phase);
    assert!(revision.planner_running && !revision.has_active_executions);
    assert_eq!(crate::snapshot_view::snapshot_metadata(&state).unwrap()["activityFacts"]["plannerRunning"], true);
    let catalog = CATALOGS.get().unwrap().lock().unwrap()[&fixture.path].1.clone();
    {
        let catalog = catalog.lock().unwrap();
        assert!(catalog.runs["idle-0"].state.is_none());
        let projected = catalog.runs["revision"].state.as_ref().unwrap();
        assert_eq!(projected.events.capacity(), 0, "no history allocation for the sidebar");
        assert!(projected.indexes.planning_turns.is_empty());
        assert!(projected.run_metrics.is_none());
        assert_eq!(catalog.runs.values().filter(|e| e.state.is_some()).count(), RECENT_STATES + 1);
        let mut heavy = catalog.runs["revision"].clone();
        heavy.replay_bytes = MAX_REPLAY_BYTES + 1;
        assert!(!ProjectionBudget::default().admit(0, &heavy));
    }
    planning.status = Some("failed".into());
    fixture.store.append(&mut state, EventKind::PlannerTurnAborted { planning }).unwrap();
    assert!(!fixture.summaries().iter().find(|s| s.run_id == "revision").unwrap().planner_running);
    assert!(catalog.lock().unwrap().runs["revision"].state.is_none());
}

#[test]
fn sidebar_summaries_never_materialize_current_logs() {
    let fixture = Fixture::new();
    fixture.create("first", "C:/Alpha", "First");
    fixture.create("second", "/beta", "");
    fixture.create("unbound", "", "Not a workspace");
    let connection = Connection::open(&fixture.path).unwrap();
    let text = format!("broken log JSON {}", "x".repeat(2 * 1024 * 1024));
    connection.execute(
        "INSERT INTO execution_logs(run_id,execution_id,offset,bytes,text) VALUES('first','log',0,?1,?2)",
        rusqlite::params![text.len(),text],
    ).unwrap();
    let summaries = fixture.summaries();
    assert_eq!(
        summaries
            .iter()
            .map(|s| s.run_id.as_str())
            .collect::<Vec<_>>(),
        ["second", "first"]
    );
    assert_eq!(summaries[1].repository, "C:/Alpha");
    assert_eq!(summaries[1].title, "First");
    assert_eq!(summaries[0].title, "");
}

#[test]
fn sidebar_order_stays_at_creation_order_when_appending_to_older_conversation() {
    let fixture = Fixture::new();
    let mut first = fixture.create("first", "/repo", "First");
    let config = first.mode.compile_view().config.clone().unwrap();
    let graph: Graph = serde_json::from_value(serde_json::json!({
        "nodes": [{"id":"task", "task":"Work"}], "edges":[]
    }))
    .unwrap();
    fixture
        .store
        .append(&mut first, EventKind::DraftEdited { graph, config, invalidated: Some(vec![]) })
        .unwrap();
    let _second = fixture.create("second", "/repo", "Second");
    let yesterday = crate::model::now() - 86_400_000;
    Connection::open(&fixture.path).unwrap().execute(
        "UPDATE events SET timestamp = ?1 WHERE run_id = 'first'", [yesterday],
    ).unwrap();
    assert_eq!(
        fixture
            .summaries()
            .iter()
            .map(|s| s.run_id.as_str())
            .collect::<Vec<_>>(),
        ["second", "first"]
    );
    assert_eq!(fixture.summaries()[1].updated_at, yesterday);
    fixture
        .store
        .append(
            &mut first,
            EventKind::Invalidated {
                identity: None,
                replaces_sequence: None,
                prepared_session: None,
                nodes: vec!["task".into()],
                target: "task".into(),
                literal_slash: false,
                instruction: "Follow-up".into(),
                human: true,
                request_id: None,
                images: None,
                workspace: None,
                source_direct: true,
            },
        )
        .unwrap();
    assert_eq!(
        fixture
            .summaries()
            .iter()
            .map(|s| s.run_id.as_str())
            .collect::<Vec<_>>(),
        ["second", "first"]
    );
    let updated_at = first.events.last().unwrap().timestamp;
    assert!(updated_at > yesterday);
    assert_eq!(fixture.summaries()[1].updated_at, updated_at);
    forget_catalog(&fixture.path);
    assert_eq!(fixture.summaries()[1].updated_at, updated_at);
}

#[test]
fn sidebar_cache_refreshes_after_commits_from_another_store_and_deletion() {
    let fixture = Fixture::new();
    let mut state = fixture.create("one", "/old", "Old goal");
    fixture.check(&state);
    assert_eq!(fixture.summaries()[0].title, "Old goal");
    let other = Store::open(&fixture.path).unwrap();
    let mut config = state.mode.compile_view().config.clone().unwrap();
    config.repository = "/new".into();
    other
        .append(
            &mut state,
            EventKind::DraftEdited {
                graph: Graph::default(),
                config,
                invalidated: Some(vec![]),
            },
        )
        .unwrap();
    fixture.check(&state);
    assert_eq!(fixture.summaries()[0].plan_type.as_deref(), Some("graph"));
    let connection = Connection::open(&fixture.path).unwrap();
    connection
        .execute("INSERT INTO deleted_runs(run_id) VALUES('one')", [])
        .unwrap();
    assert!(fixture.summaries().is_empty());
    connection
        .execute_batch("DELETE FROM events; DELETE FROM deleted_runs;")
        .unwrap();
    assert!(fixture.summaries().is_empty());
    fixture.create("replacement", "/replacement", "New after cleanup");
    assert_eq!(fixture.summaries()[0].run_id, "replacement");
}

#[test]
fn sidebar_status_matches_reducer_including_standalone_mergers_and_dirty_nodes() {
    let fixture = Fixture::new();
    let mut state = fixture.create("status", "/repo", "Status");
    let graph: Graph = serde_json::from_value(serde_json::json!({
        "nodes": [{"id":"worker", "task":"Work"}], "edges":[]
    }))
    .unwrap();
    let config = state.mode.compile_view().config.clone().unwrap();
    for kind in [
        EventKind::DraftEdited { graph, config, invalidated: Some(vec![]) },
        EventKind::Approved {
            base: "base".into(),
        },
        EventKind::Started {
            execution: execution("node", "worker"),
            message_sequences: Some(vec![]),
            fresh_restart: false,
        },
        // Pause intent does not make a draining execution idle.
        EventKind::Paused { paused: true },
        EventKind::Finished {
            execution_id: "node".into(),
            head: "head".into(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        },
        EventKind::Paused { paused: false },
        EventKind::Settled,
        // Completed Run + running standalone Merger must still be watched.
        EventKind::MergerStarted {
            execution: Execution {
                    merger_target: Some(crate::model::MergerTarget::Publication),
                    ..execution("standalone", "merger")
                },
        },
        EventKind::MergerFinished {
            execution_id: "standalone".into(),
            head: "head".into(),
            output_bytes: 0,
            metrics: None,
        },
        EventKind::PublicationStarted {
            repository: "/repo".into(),
            heads: vec!["head".into()],
        },
        EventKind::MergerStarted {
            execution: Execution {
                    merger_target: Some(crate::model::MergerTarget::Publication),
                    ..execution("publication", "merger")
                },
        },
        EventKind::MergerFailed {
            execution_id: "publication".into(),
            error: "conflict".into(),
            output_bytes: 0,
            metrics: None,
        },
        EventKind::PublicationFailed {
            error: "conflict".into(),
        },
        EventKind::PublicationCompleted {
            head: "published".into(),
        },
        EventKind::Invalidated {
            identity: None,
            replaces_sequence: None,
            prepared_session: None,
            nodes: vec!["worker".into()],
            target: "worker".into(),
            literal_slash: false,
            instruction: "Follow-up".into(),
            human: true,
            request_id: None,
            images: None,
            workspace: None,
            source_direct: true,
        },
        EventKind::Paused { paused: true },
    ] {
        fixture.store.append(&mut state, kind).unwrap();
        fixture.check(&state);
    }
    assert!(state.paused);
    assert_eq!(state.nodes["worker"].status, "dirty");
    assert!(!fixture.summaries()[0].has_active_executions);
}

#[test]
fn sidebar_image_only_followup_does_not_replace_a_running_turn() {
    let fixture = Fixture::new();
    let mut state = fixture.create("images", "/repo", "Images");
    let config = state.mode.compile_view().config.clone().unwrap();
    let graph = serde_json::from_value(serde_json::json!({
        "nodes":[{"id":"task", "task":"Work"}], "edges":[]
    })).unwrap();
    for kind in [
        EventKind::DraftEdited { graph, config, invalidated: Some(vec![]) },
        EventKind::Approved { base: "base".into() },
        EventKind::Started {
            execution: execution("live", "task"), message_sequences: Some(vec![]), fresh_restart: false,
        },
    ] {
        fixture.store.append(&mut state, kind).unwrap();
    }
    fixture.check(&state);
    for len in [128, 8192] {
        fixture.store.append(&mut state, EventKind::Invalidated {
            identity: None,
            replaces_sequence: None,
            prepared_session: None,
            nodes: vec!["task".into()], target: "task".into(), literal_slash: false,
            instruction: String::new(), human: true, request_id: None,
            images: Some(vec![serde_json::from_value(serde_json::json!({
                "mimeType":"image/png", "data":"A".repeat(len)
            })).unwrap()]),
            workspace: None, source_direct: true,
        }).unwrap();
        assert_eq!(state.phase, "running");
        fixture.check(&state);
    }
    forget_catalog(&fixture.path);
    fixture.check(&state);
}

#[test]
fn sidebar_title_edits_use_the_canonical_reducer() {
    let fixture = Fixture::new();
    let mut state = Snapshot { run_id: "serial".into(), ..Default::default() };
    fixture.store.append(&mut state, EventKind::DirectOpened {
        goal: "Original".into(),
        config: crate::model::DirectConfig { repository: "/repo".into(), ..Default::default() },
        origin: crate::model::DirectOrigin::Standalone,
        literal_slash: false,
        images: None,
    }).unwrap();
    assert_eq!(fixture.store.conversation_preview("serial").unwrap().unwrap().first_prompt, "Original");
    fixture
        .store
        .append(
            &mut state,
            EventKind::Started {
                execution: execution("anchor", "task"),
                message_sequences: Some(vec![]),
                fresh_restart: false,
            },
        )
        .unwrap();
    for first_turn in [false, true] {
        fixture
            .store
            .append(
                &mut state,
                EventKind::ConversationEdited {
                    literal_slash: false,
                    nodes: vec!["task".into()],
                    target: "task".into(),
                    instruction: "Edited".into(),
                    images: None,
                    writer_execution_id: None,
                    session_cut: None,
                    from_execution_id: "anchor".into(),
                    from_event_sequence: 1,
                    from_output_offset: Some(17),
                    retained_steer_sequences: vec![],
                    old_instruction: "Original".into(),
                    first_turn,
                    selected_version: None,
                    source_direct: true,
                },
            )
            .unwrap();
        fixture.check(&state);
    }
    assert_eq!(fixture.summaries()[0].title, "Edited");
    assert_eq!(state.direct_node().unwrap().task, "Edited");
    fixture.store.check_replay_cuts(&state, |_, loaded| {
        assert_eq!(loaded.repository(), Some("/repo"));
        assert!(loaded.mode.compile_view().graph.nodes.is_empty() && loaded.mode.compile_view().plan.is_none() && loaded.mode.compile_view().config.is_none());
        assert_eq!(loaded.direct_node().unwrap().task, "Edited");
    });
    let mut state = fixture.create("graph", "/repo", "Original");
    fixture
        .store
        .append(
            &mut state,
            EventKind::PlannerConversationEdited {
                literal_slash: false,
                instruction: "Planner first turn".into(),
                old_instruction: "Original".into(),
                first_turn: true,
                selected_version: None,
                from_message_timestamp: None,
                from_occurrence: None,
                planner_cut: crate::model::PlannerCut::default().for_attempt("next"),
            },
        )
        .unwrap();
    fixture.check(&state);
}

#[test]
fn sidebar_isolates_corrupt_runs_and_recovers_after_the_bad_row_is_removed() {
    let fixture = Fixture::new();
    fixture.create("healthy", "/repo", "Healthy");
    fixture.create("damaged", "/other", "Damaged");
    let connection = Connection::open(&fixture.path).unwrap();
    connection.execute("INSERT INTO events(run_id,timestamp,kind,payload) VALUES('damaged',1,'created','invalid JSON')", []).unwrap();
    let bad_row = connection.last_insert_rowid();
    let catalog = conversation_summaries(&fixture.path).unwrap();
    assert_eq!(catalog.conversations.len(), 1);
    assert_eq!(catalog.conversations[0].run_id, "healthy");
    assert_eq!(catalog.unavailable_run_ids, ["damaged"]);
    connection
        .execute("DELETE FROM events WHERE sequence=?1", [bad_row])
        .unwrap();
    let catalog = conversation_summaries(&fixture.path).unwrap();
    assert_eq!(catalog.conversations.len(), 2);
    assert!(catalog.unavailable_run_ids.is_empty());
    // A valid JSON event with an invalid reference must also stay isolated.
    connection
        .execute(
            "INSERT INTO events(run_id,timestamp,kind,payload) VALUES('damaged',1,'started',?1)",
            [serde_json::to_string(&EventKind::Started {
                execution: execution("missing", "nonexistent"),
                message_sequences: Some(vec![]),
                fresh_restart: false,
            })
            .unwrap()],
        )
        .unwrap();
    assert_eq!(
        conversation_summaries(&fixture.path)
            .unwrap()
            .unavailable_run_ids,
        ["damaged"]
    );
}

#[test]
fn sidebar_summary_reflects_conversation_rename_without_changing_original_goal() {
    let fixture = Fixture::new();
    let mut state = fixture.create("renamed-run", "/repo", "Original prompt");
    fixture.check(&state);
    fixture
        .store
        .append(
            &mut state,
            EventKind::ConversationRenamed {
                title: "Sidebar Custom Title".into(),
            },
        )
        .unwrap();
    fixture.check(&state);
    let loaded = fixture.store.load("renamed-run").unwrap();
    assert_eq!(loaded.original_goal, "Original prompt");
    assert_eq!(loaded.title.as_deref(), Some("Sidebar Custom Title"));
}

#[test]
fn retired_draft_edits_and_workspace_requests_are_not_replayed() {
    let draft = serde_json::json!({
        "type":"draft_edited", "graph":{"nodes":[],"edges":[]},
        "config":{"repository":"repo","model":"test/model"}
    });
    assert!(serde_json::from_value::<EventKind>(draft.clone()).is_err());
    let mut current = draft;
    current["invalidated"] = serde_json::json!([]);
    assert!(serde_json::from_value::<EventKind>(current).is_ok());
    for kind in ["workspace_isolation_requested", "planner_workspace_snapshotted"] {
        assert!(serde_json::from_value::<EventKind>(serde_json::json!({"type":kind})).is_err());
    }
}

#[test]
fn original_goal_survives_graph_replay_and_checkpoint_without_reentering_ir() {
    let fixture = Fixture::new();
    let mut state = fixture.create("revised", "/repo", "Opening");
    let config = state.mode.compile_view().config.clone().unwrap();
    let graph = serde_json::json!({
        "nodes": [{"id": "work", "task": "Revised", "isolatedWorkspace": false}], "edges": [],
    });
    fixture.store.append(&mut state, EventKind::DraftEdited {
        graph: serde_json::from_value(graph.clone()).unwrap(), config, invalidated: Some(vec![]),
    }).unwrap();
    let loaded = fixture.store.load("revised").unwrap();
    assert_eq!(loaded.original_goal, "Opening");
    assert_eq!(fixture.summaries()[0].title, "Opening");
    assert_eq!(fixture.store.conversation_preview("revised").unwrap().unwrap().first_prompt, "Opening");
    fixture.store.save_checkpoint(&loaded, false);
    let (_, checkpoint) = fixture.store.load_valid_checkpoint("revised").unwrap().unwrap();
    assert_eq!(checkpoint.original_goal, "Opening");
    assert_eq!(serde_json::json!(checkpoint.mode.compile_view().graph), graph);
    fixture.store.connection.execute(
        "UPDATE events SET payload=json_set(payload, '$.graph.originalGoal', 'Stale draft')
         WHERE run_id='revised' AND kind='created'", [],
    ).unwrap();
    assert!(fixture.store.load("revised").is_err());
}

#[test]
fn sidebar_preview_uses_the_first_prompt_and_latest_event_time() {
    let fixture = Fixture::new();
    let mut state = fixture.create("preview", "/repo", "First prompt");
    let created_at = state.events[0].timestamp;
    let config = state.mode.compile_view().config.clone().unwrap();
    fixture
        .store
        .append(
            &mut state,
            EventKind::DraftEdited {
                graph: Graph::default(),
                config,
                invalidated: Some(vec![]),
            },
        )
        .unwrap();
    assert_eq!(state.original_goal, "First prompt");
    let updated_at = created_at + 1_000;
    fixture.store.connection.execute(
        "UPDATE events SET timestamp = ?1 WHERE sequence = ?2",
        params![updated_at, state.events.last().unwrap().sequence],
    ).unwrap();

    let reader = Store::open_reader(&fixture.path).unwrap();
    let preview = reader.conversation_preview("preview").unwrap().unwrap();
    assert_eq!(preview.updated_at, updated_at);
    assert_eq!(preview.first_prompt, "First prompt");
    assert!(reader.conversation_preview("missing").unwrap().is_none());
}

#[test]
fn sidebar_summary_truncates_oversized_goal_titles_at_char_boundary() {
    let fixture = Fixture::new();
    let huge_goal = format!("前缀报错：{}", "日志行\n".repeat(40_000));
    fixture.create("huge-goal-run", "/repo", &huge_goal);
    let summary = fixture
        .summaries()
        .into_iter()
        .find(|s| s.run_id == "huge-goal-run")
        .unwrap();
    assert!(summary.title.starts_with("前缀报错："));
    assert!(summary.title.ends_with('…'));
    assert!(summary.title.chars().count() <= MAX_SUMMARY_TITLE_CHARS + 1);
    let loaded = fixture.store.load("huge-goal-run").unwrap();
    assert_eq!(loaded.original_goal, huge_goal);
}

#[test]
fn sidebar_catalog_reopens_replaced_database_file_and_handles_log_only_commits() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("events.sqlite");
    {
        let store = Store::open(&db_path).unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": "/alpha", "model": "test/model", "maxParallel": 1
        }))
        .unwrap();
        let mut state = Snapshot {
            run_id: "initial-run".into(),
            ..Default::default()
        };
        store
            .append(
                &mut state,
                EventKind::Created {
                    goal: "Initial".into(),
                    graph: Graph::default(),
                    config,
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
        assert_eq!(
            conversation_summaries(&db_path).unwrap().conversations[0].run_id,
            "initial-run"
        );
        // Log-only commits advance SQLite data_version without mutating events.
        store
            .append(
                &mut state,
                EventKind::Output {
                    execution_id: "exec-1".into(),
                    text: "streamed chunk\n".into(),
                },
            )
            .unwrap();
        assert_eq!(
            conversation_summaries(&db_path).unwrap().conversations[0].run_id,
            "initial-run"
        );
    }

    // Replace the SQLite file at the same path via rename; the cached connection
    // must detect the new file identity instead of reading the unlinked inode.
    let replacement = directory.path().join("replacement.sqlite");
    {
        let store = Store::open(&replacement).unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": "/beta", "model": "test/model", "maxParallel": 1
        }))
        .unwrap();
        let mut state = Snapshot {
            run_id: "replaced-run".into(),
            ..Default::default()
        };
        store
            .append(
                &mut state,
                EventKind::Created {
                    goal: "Replaced".into(),
                    graph: Graph::default(),
                    config,
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
    }
    // Windows locks open SQLite files against replacement. Release just the
    // handle, keeping the cached identity and projection so the test still
    // requires the catalog to notice and reopen the replacement database.
    #[cfg(windows)]
    {
        let catalogs = CATALOGS.get().unwrap().lock().unwrap();
        let mut cached = catalogs.get(&db_path).unwrap().1.lock().unwrap();
        cached.connection = Connection::open_in_memory().unwrap();
    }
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(directory.path().join(format!("events.sqlite{suffix}")));
    }
    std::fs::rename(&replacement, &db_path).unwrap();

    let summaries = conversation_summaries(&db_path).unwrap().conversations;
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].run_id, "replaced-run");
    assert_eq!(summaries[0].title, "Replaced");
    forget_catalog(&db_path);
}
