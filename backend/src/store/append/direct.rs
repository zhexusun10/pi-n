//! Fault injection uses a disposable Run store and a second connection.
use super::*;
use crate::attachment_inputs;
use crate::model::{DirectConfig, DirectOrigin, ImageAttachment, InputAction, InputIdentity};
use uuid::Uuid;

struct Cause;

impl outbox::Producer for Cause {
    fn prepare(&self, _: &Snapshot, kinds: &[EventKind]) -> Result<Vec<outbox::Message>, String> {
        assert!(matches!(kinds, [EventKind::DirectOpened { .. }]));
        Ok(vec![outbox::Message {
            index: 0,
            topic: "test.input",
            payload: "submitted".into(),
            replace_pending: false,
        }])
    }

    fn committed(&self, topic: &str) {
        assert_eq!(topic, "test.input");
    }
}

fn opening() -> EventKind {
    EventKind::DirectOpened {
        goal: "question".into(),
        config: DirectConfig::default(),
        origin: DirectOrigin::Standalone,
        literal_slash: false,
        images: None,
    }
}

#[test]
fn direct_ownership_images_outbox_selection_and_receipt_share_one_commit() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let mut writer = Store::open(&path).unwrap();
    let reader = Store::open_reader(&path).unwrap();
    let run = Uuid::new_v4().to_string();
    let mut state = Snapshot {
        run_id: run.clone(),
        ..Default::default()
    };
    writer.select_run(Some("previous")).unwrap();
    writer.producer = Some(Box::new(Cause));
    let receipt = CommandReceipt {
        token: "test-receipt".into(),
        run: Some(run.clone()),
        payload: "accepted".into(),
        sealed: true,
        committed: Default::default(),
        retention_ms: 60_000,
        capacity: 16,
    };
    let prepare = |name| {
        let id = Uuid::new_v4().to_string();
        attachment_inputs::store(root.path(), None, &id, name, b"original").unwrap()
    };
    let file = prepare("file.txt");
    let photo = prepare("image.png");
    let images = vec![ImageAttachment {
        r#type: "image".into(),
        name: Some("image.png".into()),
        mime_type: "image/png".into(),
        original_path: Some(attachment_inputs::display_path(&photo)),
        data: "ABCD".repeat(2048),
    }];
    let opening = EventKind::DirectOpened {
        goal: attachment_inputs::format_mention(&file),
        config: DirectConfig {
            repository: root.path().to_string_lossy().into(),
            ..Default::default()
        },
        origin: DirectOrigin::HomePrompt,
        literal_slash: false,
        images: Some(images.clone()),
    };
    let count = |table| {
        reader
            .connection
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get::<_, usize>(0)
            })
            .unwrap()
    };
    let transferred = Cell::new(false);
    let submit = |state: &mut Snapshot| {
        writer.commit_command(
            state,
            vec![opening.clone()],
            |_| assert!(transferred.get()),
            CommitOptions {
                receipt: Some(&receipt),
                select_run: true,
                after_commit: Some(Box::new(|| {
                    assert!(receipt.committed.get());
                    assert_eq!(
                        reader.selected_run().unwrap().as_deref(),
                        Some(run.as_str())
                    );
                    assert_eq!(
                        reader
                            .read_receipt("test-receipt", now())
                            .unwrap()
                            .as_deref(),
                        Some("accepted")
                    );
                    assert_eq!(reader.owned_cleanup_targets(&run).unwrap().len(), 2);
                    assert_eq!(count("event_images"), 1);
                    assert_eq!(count("event_outbox"), 1);
                    transferred.set(true);
                })),
                ..Default::default()
            },
        )
    };
    for table in [
        "run_owned_directories",
        "event_images",
        "events",
        "event_outbox",
        "workspace_selection",
        "operation_receipts",
    ] {
        writer
            .connection
            .execute_batch(&format!(
            "CREATE TEMP TRIGGER refuse BEFORE INSERT ON {table} BEGIN SELECT RAISE(IGNORE); END;"
        ))
            .unwrap();
        assert!(
            matches!(submit(&mut state), Err(CommitError::RolledBack(_))),
            "{table}"
        );
        writer
            .connection
            .execute_batch("DROP TRIGGER refuse")
            .unwrap();
        assert_eq!(reader.selected_run().unwrap().as_deref(), Some("previous"));
        assert!(!reader.contains_run(&run).unwrap());
        for name in [
            "event_images",
            "event_outbox",
            "operation_receipts",
            "run_owned_directories",
            "cleanup_sources",
        ] {
            assert_eq!(count(name), 0, "{name} leaked after refusing {table}");
        }
        assert!(!receipt.committed.get() && !transferred.get() && state.events.is_empty());
        assert!(photo.is_file() && file.is_file());
    }
    submit(&mut state).unwrap();
    assert!(transferred.get());
    assert_eq!(
        reader.load(&run).unwrap().nodes["task"]
            .instruction_images
            .as_ref(),
        Some(&images)
    );
}

#[test]
fn direct_commit_failure_cannot_authorize_a_second_dispatch() {
    // A deferred constraint lets the INSERTs succeed, then fails COMMIT.
    // The error category must survive even if the driver rolls back on drop.
    let store = Store::open(Path::new(":memory:")).unwrap();
    store
        .connection
        .execute_batch(
            "PRAGMA foreign_keys=ON;
         CREATE TABLE admission_parent (run TEXT PRIMARY KEY);
         CREATE TABLE admission_child (run TEXT REFERENCES admission_parent(run)
           DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER uncertain AFTER INSERT ON events BEGIN
           INSERT INTO admission_child VALUES (NEW.run_id);
         END;",
        )
        .unwrap();
    let mut state = Snapshot {
        run_id: "uncertain".into(),
        ..Default::default()
    };
    let result = store.commit_command(
        &mut state,
        vec![opening()],
        |_| panic!("unverified projection"),
        CommitOptions {
            select_run: true,
            after_commit: Some(Box::new(|| panic!("unverified transfer"))),
            ..Default::default()
        },
    );
    assert!(matches!(result, Err(CommitError::Unknown(_))));
    assert!(state.events.is_empty());
    assert!(store.selected_run().unwrap().is_none());
}

#[test]
fn direct_rejects_second_opening_stale_owner_and_compile_events() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot {
        run_id: "direct".into(),
        ..Default::default()
    };
    let mut stale = state.clone();
    let approval = EventKind::Approved {
        base: String::new(),
    };
    assert!(store
        .commit_events(
            &mut state,
            vec![opening(), approval.clone()],
            |_| unreachable!()
        )
        .is_err());
    assert!(!store.contains_run("direct").unwrap());
    assert!(!store.direct_entry("direct").unwrap());
    store.append(&mut state, opening()).unwrap();
    assert!(store.direct_entry("direct").unwrap());
    assert!(store.append(&mut state, opening()).is_err());
    assert!(store.append(&mut stale, opening()).is_err());
    assert!(store.append(&mut stale, approval.clone()).is_err());
    assert!(store.append(&mut state, approval.clone()).is_err());
    let mut projection = state.clone();
    crate::model::apply(&mut projection, &Event {
        sequence: state.event_cursor() + 1, timestamp: 1, kind: approval.clone()
    });
    assert_eq!(projection.event_cursor(), state.event_cursor());
    assert!(projection.is_direct() && !projection.approved());
    assert!(store.append(&mut state, EventKind::Rejected).is_err());
    assert_eq!(store.load("direct").unwrap().events.len(), 1);
    store.save_checkpoint(&state, false);
    store
        .connection
        .execute(
            "INSERT INTO events(run_id,timestamp,payload,kind) VALUES ('direct',1,?1,'approved')",
            [serde_json::to_string(&approval).unwrap()],
        )
        .unwrap();
    assert!(store.load("direct").unwrap_err().contains("Compile event"));
    store
        .connection
        .execute("DELETE FROM checkpoints", [])
        .unwrap();
    assert!(store.load("direct").unwrap_err().contains("Compile event"));
}

#[test]
fn direct_queue_rejects_non_queue_records_instead_of_dispatching_their_text() {
    let message = |queued| EventKind::NodeMessaged {
        identity: None,
        node: "task".into(),
        instruction: "must never execute".into(),
        images: None,
        queued,
        literal_slash: false,
        request_id: None,
    };
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot { run_id: "queue".into(), ..Default::default() };
    store.append(&mut state, opening()).unwrap();
    let cursor = state.event_cursor();
    assert!(store.append(&mut state, message(false)).is_err());
    assert_eq!(state.event_cursor(), cursor);
    assert!(state.nodes["task"].pending_messages.is_empty());
    assert_eq!(store.load("queue").unwrap().event_cursor(), cursor);

    let mut raw = serde_json::to_value(message(true)).unwrap();
    assert!(serde_json::from_value::<EventKind>(raw.clone()).is_ok());
    raw.as_object_mut().unwrap().remove("queued");
    assert!(serde_json::from_value::<EventKind>(raw.clone()).is_err());
    raw["queued"] = false.into();
    assert!(serde_json::from_value::<EventKind>(raw.clone()).is_err());

    // Simulate unsupported on-disk data. A checkpoint cannot hide it,
    // and neither replay path is authorized to rewrite the original row.
    store.save_checkpoint(&state, false);
    assert_eq!(store.load_valid_checkpoint("queue").unwrap().unwrap().0, cursor);
    let original = raw.to_string();
    store.connection.execute(
        "INSERT INTO events(run_id,timestamp,payload,kind) VALUES ('queue',1,?1,'node_messaged')",
        [&original],
    ).unwrap();
    for checkpoint in [true, false] {
        if !checkpoint {
            store.connection.execute("DELETE FROM checkpoints", []).unwrap();
        }
        assert!(store.load("queue").unwrap_err().contains("Unsupported persisted event"));
        assert!(store.load_for_retention("queue").is_err());
        let saved: String = store.connection.query_row(
            "SELECT payload FROM events WHERE run_id='queue' AND kind='node_messaged'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(saved, original);
    }
}

#[test]
fn direct_request_owner_survives_all_checkpoint_cuts_and_rejects_ambiguous_history() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot {
        run_id: "identity".into(),
        ..Default::default()
    };
    store.append(&mut state, opening()).unwrap();
    let identity = InputIdentity {
        action: InputAction::Intervene,
        execution_id: None,
        branch_sequence: Some(state.event_cursor()),
        command_instance: None,
        literal_slash: true,
        follow_up: false,
    };
    let submission = EventKind::NodeMessaged {
        identity: Some(identity.clone()),
        node: "task".into(),
        instruction: "/question".into(),
        images: None,
        queued: true,
        literal_slash: true,
        request_id: Some("request".into()),
    };
    store.append(&mut state, submission.clone()).unwrap();
    let owner = state.event_cursor();
    store
        .append(
            &mut state,
            EventKind::ConversationRenamed {
                title: "later".into(),
            },
        )
        .unwrap();
    store.check_replay_cuts(&state, |_, replay| {
        let original = replay.recorded_input(false, "request").unwrap().unwrap();
        assert_eq!(original.sequence, owner);
        assert!(matches!(&original.kind, EventKind::NodeMessaged { identity: Some(id), .. } if id == &identity));
        assert!(replay.recorded_input(true, "request").unwrap().is_none());
    });
    store.connection.execute(
        "INSERT INTO events(run_id,timestamp,payload,kind) VALUES ('identity',1,?1,'node_messaged')",
        [serde_json::to_string(&submission).unwrap()],
    ).unwrap();
    assert!(store
        .load("identity")
        .unwrap()
        .recorded_input(false, "request")
        .is_err());
}
