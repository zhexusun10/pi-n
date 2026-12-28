use super::*;
use crate::model::{ImageAttachment, RecalledMessage, Snapshot};
use crate::store::Store;
use std::path::Path;

fn image(name: &str) -> ImageAttachment {
    ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "ABCD".repeat(8192),
        name: Some(name.into()),
        original_path: Some(format!("/preview/{name}")),
    }
}

fn routed(name: &str) -> EventKind {
    EventKind::Routed {
        plan_type: "serial".into(),
        images: Some(vec![image(name)]),
    }
}

fn state(id: &str) -> Snapshot {
    Snapshot {
        run_id: id.into(),
        nodes: [("task".into(), Default::default())].into_iter().collect(),
        ..Default::default()
    }
}

fn count(store: &Store) -> usize {
    store
        .connection
        .query_row("SELECT COUNT(*) FROM event_images", [], |row| row.get(0))
        .unwrap()
}

#[test]
fn events_and_checkpoints_share_bytes_without_changing_replay_or_image_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.sqlite");
    let mut store = Store::open(&path).unwrap();
    let mut live = state("a");
    store.append(&mut live, EventKind::Created {
        goal: "test".into(),
        graph: crate::model::Graph {
            nodes: vec![crate::model::Node { id: "task".into(), task: "test".into(), isolated_workspace: None }],
            edges: vec![],
        },
        // The default fixture command embeds the checkout's absolute
        // path in both records. Keep the projection size test portable.
        config: crate::model::Config {
            #[cfg(feature = "fixture")]
            pi_args: vec![],
            ..Default::default()
        },
        planning_id: None,
        planning: None,
    }).unwrap();
    store.append(&mut live, routed("first")).unwrap();
    let mut inline = image("small");
    inline.data = "piNImageBlob".into();
    store
        .append_batch(
            &mut live,
            vec![
                EventKind::NodeInputBound {
                    node: "task".into(),
                    turn_id: uuid::Uuid::new_v4(),
                    channel: crate::model::NodeChannel::User,
                    execution_id: "attempt".into(),
                    replay_of: None,
                    session_bytes: None,
                    literal_slash: false,
                    instruction: "hello".into(),
                    images: Some(vec![image("second"), inline]),
                },
                EventKind::Started {
                    execution: serde_json::from_value(serde_json::json!({
                        "id":"attempt", "node":"task", "revision":1, "attempt":1, "sessionId":"session",
                        "worktree":"/repo", "before":"base", "status":"running", "startedAt":1
                    })).unwrap(),
                    message_sequences: Some(vec![]),
                    fresh_restart: true,
                },
                EventKind::QueueWithdrawalRecorded {
                    request_id: "withdraw".into(),
                    node: None,
                    scope: crate::model::WithdrawalScope::RecoverStopped { execution_id: "attempt".into() },
                    messages: vec![RecalledMessage {
                        text: "hello".into(),
                        images: Some(vec![image("third")]),
                    }],
                },
            ],
        )
        .unwrap();
    store.save_checkpoint(&live, true);
    assert_eq!(count(&store), 1);
    let bytes: usize = store.connection.query_row(
        "SELECT (SELECT sum(length(payload)) FROM events) + (SELECT length(payload) FROM checkpoints)",
        [], |row| row.get(0),
    ).unwrap();
    assert!(bytes < 4096, "image body leaked into projection: {bytes}");
    let raw: String = store
        .connection
        .query_row(
            "SELECT payload FROM events WHERE kind='queue_withdrawal_recorded'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(matches!(
        reduced_event(&raw).unwrap(),
        EventKind::QueueWithdrawalRecorded { .. }
    ));
    drop(store);

    let reader = Store::open_reader(&path).unwrap();
    let (_, metadata) = reader.read_checkpoint("a", false).unwrap().unwrap();
    assert!(metadata.nodes["task"].instruction_images.as_ref().unwrap()[0].data.is_empty());
    let (_, checkpoint) = reader.load_valid_checkpoint("a").unwrap().unwrap();
    assert_eq!(
        checkpoint.nodes["task"].instruction_images,
        Some(vec![image("first")])
    );
    let replay = reader.load_weighted("a").unwrap().unwrap();
    assert!(replay.bytes >= 3 * image("first").data.len());
    assert_eq!(
        serde_json::to_value(&live.events).unwrap(),
        serde_json::to_value(&replay.state.events).unwrap()
    );
    let store = Store::open_writer(&path).unwrap();
    store
        .connection
        .execute("DELETE FROM checkpoints", [])
        .unwrap();
    assert_eq!(
        serde_json::to_value(&live.events).unwrap(),
        serde_json::to_value(&reader.load("a").unwrap().events).unwrap()
    );
}

#[test]
fn retention_replays_both_sides_of_a_checkpoint_without_hydrating_blobs() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut live = state("retention");
    store.append(&mut live, routed("prefix")).unwrap();
    store.append(&mut live, EventKind::SourceSnapshotted { head: "before".into() }).unwrap();
    store.append(&mut live, EventKind::FeedbackResolved {
        execution_id: "sender".into(), disposition: "applied".into(),
    }).unwrap();
    store.save_checkpoint(&live, false);
    store.append(&mut live, routed("suffix")).unwrap();
    store.append(&mut live, EventKind::SourceSnapshotted { head: "after".into() }).unwrap();
    let reads = || crate::store::ACCESS_COUNTS.with_borrow(|counts| counts.image_reads);
    let before = reads();
    let (retained, covered) = store.load_for_retention("retention").unwrap();
    assert_eq!(reads(), before);
    assert_eq!(covered, std::collections::BTreeSet::from(["before".into()]));
    assert_eq!(retained.resolved_feedback_sender_ids(), live.resolved_feedback_sender_ids());
    let heads: Vec<_> = retained.events.iter().filter_map(|e| match &e.kind {
        EventKind::SourceSnapshotted { head } => Some(head.as_str()), _ => None,
    }).collect();
    assert_eq!(heads, ["after"]);
    let images = retained.nodes["task"].instruction_images.as_ref().unwrap();
    assert_eq!(images[0].name.as_deref(), Some("suffix"));
    assert!(images[0].data.is_empty());
    let restored = store.load("retention").unwrap();
    assert!(reads() > before);
    assert_eq!(restored.nodes["task"].instruction_images, Some(vec![image("suffix")]));
}

#[test]
fn image_writes_roll_back_and_corruption_never_borrows_another_runs_data() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut a = state("a");
    store.connection.execute_batch("CREATE TEMP TRIGGER fail BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'rollback'); END;").unwrap();
    assert!(store.append(&mut a, routed("first")).is_err());
    assert_eq!(count(&store), 0);
    assert!(a.events.is_empty());
    store.connection.execute_batch("DROP TRIGGER fail").unwrap();
    store.append(&mut a, routed("first")).unwrap();
    store.append(&mut state("b"), routed("other")).unwrap();
    assert_eq!(count(&store), 2);
    let revision = || store.run_history_revision("a").unwrap().unwrap();
    let before = revision();
    store
        .connection
        .execute("UPDATE event_images SET data='bad' WHERE run_id='a'", [])
        .unwrap();
    assert!(store.load("a").is_err());
    let changed = revision();
    assert!(changed != before, "cached replay must recheck modified image data");
    assert!(store.append(&mut a, routed("again")).is_err());
    assert_eq!(a.events.len(), 1);
    store
        .connection
        .execute("DELETE FROM event_images WHERE run_id='a'", [])
        .unwrap();
    assert!(store.load("a").is_err());
    let removed = revision();
    assert!(removed != changed, "a missing image must retire a cached projection");
    store.delete_run("b").unwrap();
    assert!(revision() == removed, "normal Run deletion must not evict unrelated histories");
    assert_eq!(count(&store), 0);
    store.append(&mut state("c"), routed("third")).unwrap();
    store.clear().unwrap();
    assert_eq!(count(&store), 0);
}

#[test]
fn database_without_image_storage_is_rejected_without_rewriting_events() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.sqlite");
    let store = Store::open(&path).unwrap();
    store
        .connection
        .execute_batch("DROP TABLE event_images")
        .unwrap();
    let original = serde_json::to_string(&routed("legacy")).unwrap();
    store
        .connection
        .execute(
            "INSERT INTO events(run_id,timestamp,payload,kind) VALUES('a',1,?1,'routed')",
            [&original],
        )
        .unwrap();
    drop(store);
    let before = std::fs::read(&path).unwrap();
    let error = Store::open(&path).err().expect("missing event_images");
    assert!(error.contains("database schema"), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let db = rusqlite::Connection::open(&path).unwrap();
    let saved: String = db.query_row("SELECT payload FROM events WHERE run_id='a'", [], |row| row.get(0)).unwrap();
    assert_eq!(saved, original);
}
