//! Transactional index of business events, installed by the database owner.
use rusqlite::Connection;

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE run_head_epoch (
            id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, repairs INTEGER NOT NULL
         );
         INSERT INTO run_head_epoch(id,epoch,repairs) VALUES(1,0,0);",
    )?;
    db.execute_batch(
        "CREATE TABLE run_heads (
            run_id TEXT PRIMARY KEY, first_sequence INTEGER NOT NULL,
            last_sequence INTEGER NOT NULL, event_count INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX heads_first ON run_heads(first_sequence);
         CREATE INDEX heads_last ON run_heads(last_sequence);
         CREATE TRIGGER head_append AFTER INSERT ON events BEGIN
            INSERT INTO run_heads VALUES(NEW.run_id,NEW.sequence,NEW.sequence,1)
            ON CONFLICT(run_id) DO UPDATE SET
                first_sequence=MIN(first_sequence,NEW.sequence),
                last_sequence=MAX(last_sequence,NEW.sequence),event_count=event_count+1;
         END;
         -- In-place repair of an earlier event must invalidate newer projections.
         CREATE TRIGGER head_backfill AFTER INSERT ON events
         WHEN NEW.sequence < (SELECT MAX(sequence) FROM events) BEGIN
            DELETE FROM checkpoints WHERE run_id=NEW.run_id AND sequence>=NEW.sequence;
            DELETE FROM run_metadata WHERE run_id=NEW.run_id;
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         CREATE TRIGGER head_hide AFTER INSERT ON deleted_runs BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1;
         END;
         CREATE TRIGGER head_unhide AFTER DELETE ON deleted_runs BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1;
         END;
         CREATE TRIGGER head_delete AFTER DELETE ON events
         WHEN EXISTS (SELECT 1 FROM run_heads WHERE run_id=OLD.run_id) BEGIN
            DELETE FROM checkpoints WHERE run_id=OLD.run_id AND sequence>=OLD.sequence;
            DELETE FROM run_metadata WHERE run_id=OLD.run_id;
            DELETE FROM run_heads WHERE run_id=OLD.run_id AND event_count=1;
            UPDATE run_heads SET event_count=event_count-1,
                first_sequence=(SELECT MIN(sequence) FROM events WHERE run_id=OLD.run_id),
                last_sequence=(SELECT MAX(sequence) FROM events WHERE run_id=OLD.run_id)
            WHERE run_id=OLD.run_id;
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         CREATE TRIGGER head_rekey AFTER UPDATE OF run_id,sequence ON events BEGIN
            DELETE FROM run_heads WHERE run_id IN (OLD.run_id,NEW.run_id);
            INSERT INTO run_heads SELECT run_id,MIN(sequence),MAX(sequence),COUNT(*)
                FROM events WHERE run_id IN (OLD.run_id,NEW.run_id) GROUP BY run_id;
         END;
         -- Image bodies are part of history even though an in-place repair
         -- leaves every event sequence untouched. Normal Run deletion drops
         -- the head first and must not invalidate unrelated cached histories.
         CREATE TRIGGER image_repair AFTER UPDATE ON event_images BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         CREATE TRIGGER image_delete AFTER DELETE ON event_images
         WHEN EXISTS (SELECT 1 FROM run_heads WHERE run_id=OLD.run_id) BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         -- A repaired transcript may have exactly the old byte length. Normal
         -- writers only extend a short UTF-8 tail or insert a fresh block;
         -- neither operation should invalidate unrelated Run projections.
         CREATE TRIGGER log_repair AFTER UPDATE ON execution_logs
         WHEN NEW.run_id != OLD.run_id OR NEW.execution_id != OLD.execution_id
           OR NEW.offset != OLD.offset OR NEW.bytes <= OLD.bytes
           OR substr(CAST(NEW.text AS BLOB),1,OLD.bytes) != CAST(OLD.text AS BLOB) BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         CREATE TRIGGER log_delete AFTER DELETE ON execution_logs
         WHEN EXISTS (SELECT 1 FROM run_heads WHERE run_id=OLD.run_id) BEGIN
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;
         CREATE TRIGGER head_repair AFTER UPDATE ON events BEGIN
            DELETE FROM checkpoints WHERE (run_id=OLD.run_id AND sequence>=OLD.sequence)
                                       OR (run_id=NEW.run_id AND sequence>=NEW.sequence);
            DELETE FROM run_metadata WHERE run_id IN (OLD.run_id,NEW.run_id);
            UPDATE run_head_epoch SET epoch=epoch+1, repairs=repairs+1;
         END;",
    )?;
    Ok(())
}

/// The head index is part of the current store, not an optional projection
/// to install on first read. Scan the covering events_run index once at owner
/// admission, never on a poll. A global maximum cannot prove per-Run coverage.
pub(super) fn validate(db: &Connection) -> Result<(), String> {
    let valid: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM run_head_epoch WHERE id=1)
             AND NOT EXISTS (
                 SELECT 1 FROM (
                     SELECT run_id, MIN(sequence) AS first_seq, MAX(sequence) AS last_seq, COUNT(*) AS n
                     FROM events INDEXED BY events_run GROUP BY run_id
                 ) AS e FULL JOIN run_heads AS h ON e.run_id=h.run_id
                 WHERE h.first_sequence IS NOT e.first_seq OR h.last_sequence IS NOT e.last_seq
                    OR h.event_count IS NOT e.n
             )
             AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
                ('head_append','head_backfill','head_delete','head_repair','head_rekey','head_hide',
                 'head_unhide','image_repair','image_delete','log_repair','log_delete'))=11",
        [], |row| row.get(0),
    ).map_err(|error| error.to_string())?;
    if !valid {
        return Err("missing or inconsistent Run heads or maintenance triggers".into());
    }
    Ok(())
}

/// Ordinary appends advance SQLite's AUTOINCREMENT sequence. Deletions,
/// visibility changes and repairs also invalidate incremental readers even if
/// they didn't touch the newest Run. Log appends and accounting writes affect neither.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct HeadStamp {
    pub sequence: i64,
    pub epoch: i64,
    // In-place maintenance may preserve both sequence and event count.
    pub repairs: i64,
}

pub(crate) fn head_stamp(db: &Connection) -> Result<HeadStamp, String> {
    db.prepare_cached(
        "SELECT (SELECT COALESCE(MAX(last_sequence),0) FROM run_heads), epoch, repairs FROM run_head_epoch WHERE id=1",
    ).and_then(|mut query| query.query_row([], |row| Ok(HeadStamp {
        sequence: row.get(0)?, epoch: row.get(1)?, repairs: row.get(2)?,
    }))).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::super::Store;

    #[test]
    fn incomplete_run_index_is_rejected_without_backfilling_or_replacing_history() {
        for change in [
            "DELETE FROM run_heads WHERE run_id='a'",
            "UPDATE run_heads SET first_sequence=2 WHERE run_id='a'",
            "UPDATE run_heads SET last_sequence=1 WHERE run_id='a'",
            "UPDATE run_heads SET event_count=3 WHERE run_id='a'",
            "INSERT INTO run_heads VALUES('orphan',1,1,1)",
            "DELETE FROM run_heads",
            "DROP TRIGGER head_append",
            "DROP TABLE run_heads",
        ] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("events.sqlite");
            let initial = Store::open(&path).unwrap();
            initial.connection.execute_batch(
                "INSERT INTO events(run_id,timestamp,payload,kind) VALUES
                    ('a',1,'{}','paused'),('a',2,'{}','paused'),('b',3,'{}','paused');"
            ).unwrap();
            initial.connection.execute_batch(change).unwrap();
            drop(initial);
            let before = std::fs::read(&path).unwrap();
            let error = Store::open(&path).err().expect("incomplete Run index");
            assert!(error.contains("Run index") || error.contains("database schema"), "{error}");
            assert_eq!(std::fs::read(&path).unwrap(), before);
        }
    }

    #[test]
    fn log_repairs_retire_readers_but_utf8_tail_growth_and_run_deletion_do_not() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let db = &store.connection;
        db.execute_batch("INSERT INTO events(run_id,timestamp,payload,kind) VALUES('r',1,'{}','paused');").unwrap();
        let initial = store.head_stamp().unwrap();
        super::super::logs::append_chunks(db, "r", "e", 0, "你").unwrap();
        super::super::logs::append_chunks(db, "r", "e", 3, "好").unwrap();
        assert_eq!(store.head_stamp().unwrap(), initial);
        db.execute("UPDATE execution_logs SET text='世界'", []).unwrap();
        assert_eq!(store.head_stamp().unwrap().repairs, initial.repairs + 1);
        db.execute("DELETE FROM execution_logs", []).unwrap();
        assert_eq!(store.head_stamp().unwrap().repairs, initial.repairs + 2);
        super::super::logs::append_chunks(db, "r", "e", 0, "again").unwrap();
        store.delete_run("r").unwrap();
        assert_eq!(store.head_stamp().unwrap().repairs, initial.repairs + 2);
    }

    #[test]
    fn run_heads_track_commits_repairs_rollback_and_clear() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let initial = Store::open(&path).unwrap();
        initial
            .connection
            .execute_batch(
                "INSERT INTO events(run_id,timestamp,payload,kind) VALUES
             ('a',1,'{}','paused'),('b',2,'{}','paused'),('a',3,'{}','paused');",
            )
            .unwrap();
        drop(initial);
        let store = Store::open(&path).unwrap();
        let db = &store.connection;
        let check = || {
            let mismatches: usize = db.query_row(
                "WITH actual AS (SELECT run_id, MIN(sequence), MAX(sequence), COUNT(*) FROM events GROUP BY run_id)
                 SELECT (SELECT COUNT(*) FROM (SELECT * FROM actual EXCEPT SELECT * FROM run_heads)) +
                        (SELECT COUNT(*) FROM (SELECT * FROM run_heads EXCEPT SELECT * FROM actual))",
                [], |row| row.get(0),
            ).unwrap();
            assert_eq!(mismatches, 0);
        };
        check();
        assert_eq!(store.runs().unwrap(), ["a", "b"]);
        let before = store.head_stamp().unwrap();
        db.execute_batch(
            "BEGIN; INSERT INTO events(run_id,timestamp,payload,kind) VALUES('c',4,'{}','paused');
                          DELETE FROM events WHERE sequence=1; ROLLBACK;",
        )
        .unwrap();
        check();
        assert_eq!(store.head_stamp().unwrap(), before);
        db.execute_batch("DELETE FROM events WHERE sequence=1;")
            .unwrap();
        check();
        assert_ne!(store.head_stamp().unwrap(), before);
        db.execute_batch("UPDATE events SET run_id='a' WHERE run_id='b';")
            .unwrap();
        check();
        store.clear().unwrap();
        check();
        assert!(store.runs().unwrap().is_empty());
    }
}
