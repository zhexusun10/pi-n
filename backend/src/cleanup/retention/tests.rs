use super::*;
use crate::{
    cleanup::shadow_retention_for_repository as collect,
    model::{direct_graph, EventKind, Snapshot},
    runtime::Runtime,
    store::ACCESS_COUNTS,
};

pub(super) fn replays() -> usize {
    ACCESS_COUNTS.with_borrow(|counts| counts.replays)
}

fn create(store: &Store, id: &str, repository: &Path) -> Snapshot {
    let mut state = Snapshot {
        run_id: id.to_owned(),
        ..Default::default()
    };
    store
        .append(
            &mut state,
            EventKind::Created {
                goal: String::new(),
                graph: direct_graph("work"),
                config: serde_json::from_value(serde_json::json!({
                    "repository": repository, "model": "test", "maxParallel": 1
                }))
                .unwrap(),
                planning_id: None,
                planning: None,
            },
        )
        .unwrap();
    store
        .append(&mut state, EventKind::Approved { base: id.into() })
        .unwrap();
    assert!(state.approved());
    state
}

#[test]
fn retention_index_replays_only_changed_runs_across_leased_readers() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Runtime::open_lazy(root.path()).unwrap();
    let writer = runtime.app.writer().unwrap();
    let other = root.path().join("other");
    std::fs::create_dir(&other).unwrap();
    let mut a = create(&writer, "a", root.path());
    create(&writer, "b", &other);
    let before = replays();
    let both = BTreeSet::from(["a".into(), "b".into()]);
    assert_eq!(
        collect(&runtime.store, "", None).unwrap(),
        (both.clone(), both.clone())
    );
    assert_eq!(replays() - before, 2);
    let reader = runtime.app.retention_reader().unwrap();
    assert_eq!(
        collect(&reader, "", Some(&other)).unwrap().0,
        BTreeSet::from(["b".into()])
    );
    assert_eq!(
        collect(&writer, "b", None).unwrap().1,
        BTreeSet::from(["a".into()])
    );
    writer
        .append(
            &mut a,
            EventKind::Output {
                execution_id: "exec".into(),
                text: "bytes".into(),
            },
        )
        .unwrap();
    assert_eq!(collect(&reader, "", None).unwrap().1, both);
    assert_eq!(
        replays() - before,
        2,
        "log-only commits do not change retention"
    );

    writer
        .append(
            &mut a,
            EventKind::PublicationCompleted {
                head: "published".into(),
            },
        )
        .unwrap();
    let (protected, views) = collect(&reader, "", None).unwrap();
    assert_eq!(
        protected,
        BTreeSet::from(["a".into(), "b".into(), "published".into()])
    );
    assert_eq!(views, BTreeSet::from(["b".into()]));
    assert_eq!(replays() - before, 3);
    writer.delete_run("b").unwrap();
    let (protected, views) = collect(&runtime.store, "", None).unwrap();
    assert!(!protected.contains("b") && views.is_empty());
    assert_eq!(replays() - before, 3, "deletion reuses unaffected evidence");
}

#[test]
fn retention_index_rejects_failed_refresh_and_rechecks_same_sequence_repairs() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.sqlite");
    let store = Store::open(&path).unwrap();
    create(&store, "a", dir.path());
    let initial = collect(&store, "", None).unwrap();
    let db = rusqlite::Connection::open(path).unwrap();
    db.execute_batch("BEGIN; UPDATE events SET payload='broken' WHERE kind='approved'; ROLLBACK;")
        .unwrap();
    let before = replays();
    assert_eq!(collect(&store, "", None).unwrap(), initial);
    assert_eq!(replays(), before);
    db.execute(
        "UPDATE events SET payload='broken' WHERE kind='approved'",
        [],
    )
    .unwrap();
    assert!(collect(&store, "", None).is_err());
    assert!(collect(&store, "", None).is_err());
    let repaired = serde_json::to_string(&EventKind::Approved {
        base: "repaired".into(),
    })
    .unwrap();
    db.execute(
        "UPDATE events SET payload=?1 WHERE kind='approved'",
        [repaired],
    )
    .unwrap();
    let expected = BTreeSet::from(["repaired".into()]);
    assert_eq!(
        collect(&store, "", None).unwrap(),
        (expected.clone(), expected)
    );
    store.clear().unwrap();
    assert_eq!(collect(&store, "", None).unwrap(), Evidence::default());
}

#[test]
fn retention_index_exclusion_and_budget_never_truncate_later_queries() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("events.sqlite")).unwrap();
    create(&store, "a", dir.path());
    create(&store, "b", dir.path());
    let both = BTreeSet::from(["a".into(), "b".into()]);
    let before = replays();
    assert_eq!(
        collect(&store, "a", None).unwrap().0,
        BTreeSet::from(["b".into()])
    );
    assert_eq!(replays() - before, 1);
    assert_eq!(collect(&store, "", None).unwrap().0, both);
    assert_eq!(replays() - before, 2);
    let tiny = RetentionIndex::default();
    for _ in 0..2 {
        let mut all = BTreeSet::new();
        tiny.visit(&store, "", 1, |row| {
            all.extend(row.protected.iter().cloned())
        })
        .unwrap();
        assert_eq!(all, both);
    }
    assert_eq!(replays() - before, 6);
}

#[test]
fn retention_index_discards_a_scan_interleaved_with_an_append() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::open_lazy(dir.path()).unwrap();
    let writer = runtime.app.writer().unwrap();
    let mut state = create(&writer, "original", dir.path());
    let store = &runtime.store;
    let result = store.retention.visit(store, "", INDEX_BYTES, |_| {
        writer
            .append(
                &mut state,
                EventKind::SourceSnapshotted {
                    head: "late".into(),
                },
            )
            .unwrap();
    });
    assert!(result.is_err());
    assert!(store.retention.0.lock().unwrap().is_none());
    let both = BTreeSet::from(["original".into(), "late".into()]);
    assert_eq!(collect(store, "", None).unwrap(), (both.clone(), both));
    let before = replays();
    create(&writer, "new", dir.path());
    assert!(collect(store, "", None).unwrap().1.contains("new"));
    assert_eq!(replays() - before, 1);
}

#[test]
fn retention_index_does_not_follow_a_replaced_database_with_an_equal_stamp() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.sqlite");
    let runtime = Runtime::open_lazy(dir.path()).unwrap();
    let app = runtime.app.clone();
    create(&runtime.store, "old", dir.path());
    let stamp = runtime.store.head_stamp().unwrap();
    assert!(collect(&runtime.store, "", None).unwrap().0.contains("old"));
    drop(runtime);
    std::fs::rename(&path, dir.path().join("old.sqlite")).unwrap();
    let replacement = Store::open(&path).unwrap();
    create(&replacement, "new", dir.path());
    assert_eq!(replacement.head_stamp().unwrap(), stamp);
    let reader = app.retention_reader().unwrap();
    assert_eq!(
        collect(&reader, "", None).unwrap().0,
        BTreeSet::from(["new".into()])
    );
}
