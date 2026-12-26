//! Bounded operation evidence, independent of Run events and replay.
//! The transport owns the versioned, redacted payload and token validation.
use super::{params, store_write_guard, Connection, OptionalExtension, Store};

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS operation_receipts (
            token TEXT UNIQUE NOT NULL, run_id TEXT, expires INTEGER NOT NULL, payload TEXT NOT NULL,
            sealed INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS receipt_expiry ON operation_receipts(expires);
         CREATE INDEX IF NOT EXISTS receipt_run ON operation_receipts(run_id);",
    )?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('operation_receipts') WHERE name='sealed')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        db.execute_batch(
            "ALTER TABLE operation_receipts ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    db.execute(
        "DELETE FROM operation_receipts WHERE expires <= ?1",
        [super::now()],
    )?;
    Ok(())
}

/// Already-redacted evidence. The Store does not know HTTP command names or
/// response shapes. The event writer supplies the actual Run and transaction.
pub(crate) struct CommandReceipt {
    pub(crate) token: String,
    pub(crate) run: String,
    pub(crate) payload: String,
    pub(crate) retention_ms: u64,
    pub(crate) capacity: usize,
}

impl CommandReceipt {
    pub(super) fn insert(&self, tx: &rusqlite::Transaction<'_>, run: &str) -> Result<(), String> {
        if self.run != run || run.is_empty() {
            return Err("Command receipt belongs to another Run".into());
        }
        let now = super::now();
        if !write(
            tx,
            &self.token,
            Some(run),
            &self.payload,
            now..now.saturating_add(self.retention_ms),
            self.capacity,
            true,
        )? {
            return Err("The command Run was deleted or its receipt already committed".into());
        }
        Ok(())
    }
}

fn write(
    tx: &rusqlite::Transaction<'_>,
    token: &str,
    run: Option<&str>,
    payload: &str,
    lifetime: std::ops::Range<u64>,
    capacity: usize,
    sealed: bool,
) -> Result<bool, String> {
    // Replacing the admission gives a long-running operation a fresh
    // eviction position. A concurrent delete must not resurrect a Run.
    // Once the event writer seals the outcome, even a stale transport
    // error on another connection cannot replace committed evidence.
    let inserted = tx
        .execute(
            "INSERT OR REPLACE INTO operation_receipts(token,run_id,expires,payload,sealed)
             SELECT ?1,?2,?3,?4,?5
             WHERE NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=?2)
               AND NOT EXISTS(SELECT 1 FROM operation_receipts WHERE token=?1 AND sealed=1)",
            params![token, run, lifetime.end, payload, sealed],
        )
        .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM operation_receipts WHERE expires <= ?1",
        [lifetime.start],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM operation_receipts WHERE rowid <=
         (SELECT rowid FROM operation_receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?1)",
        [capacity],
    )
    .map_err(|e| e.to_string())?;
    Ok(inserted == 1)
}

impl Store {
    pub(crate) fn record_receipt(
        &self,
        token: &str,
        run: Option<&str>,
        payload: &str,
        now: u64,
        expires: u64,
        capacity: usize,
    ) -> Result<bool, String> {
        let _guard = store_write_guard()?;
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let retained = write(&tx, token, run, payload, now..expires, capacity, false)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(retained)
    }

    pub(crate) fn read_receipt(&self, token: &str, now: u64) -> Result<Option<String>, String> {
        self.connection
            .query_row(
                "SELECT payload FROM operation_receipts WHERE token=?1 AND expires>?2",
                params![token, now],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migrated_journal_preserves_existing_rows_and_blocks_late_transport_errors() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("events.sqlite");
        let store = Store::open(&db).unwrap();
        let now = super::super::now();
        store
            .connection
            .execute_batch(
                "DROP TABLE operation_receipts;
             CREATE TABLE operation_receipts(token TEXT UNIQUE NOT NULL, run_id TEXT,
                    expires INTEGER NOT NULL, payload TEXT NOT NULL);",
            )
            .unwrap();
        store
            .connection
            .execute(
                "INSERT INTO operation_receipts VALUES('old','run',?1,'previous')",
                [now + 60_000],
            )
            .unwrap();
        drop(store);
        let store = Store::open(&db).unwrap();
        assert_eq!(
            store.read_receipt("old", now).unwrap().as_deref(),
            Some("previous")
        );
        let committed = CommandReceipt {
            token: "key".into(),
            run: "run".into(),
            payload: "success".into(),
            retention_ms: 60_000,
            capacity: 16,
        };
        let tx = store.connection.unchecked_transaction().unwrap();
        committed.insert(&tx, "run").unwrap();
        tx.commit().unwrap();
        let late = Store::open_writer(&db).unwrap();
        assert!(!late
            .record_receipt("key", Some("run"), "late failure", now, now + 60_000, 16)
            .unwrap());
        assert_eq!(
            store.read_receipt("key", now).unwrap().as_deref(),
            Some("success")
        );
    }

    #[test]
    fn receipt_retention_bounds_replacement_deletion_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("events.sqlite");
        let store = Store::open(&db).unwrap();
        let now = super::super::now();
        let save = |id: &str, body: &str| {
            store
                .record_receipt(id, Some(id), body, now, now + 60000, 2)
                .unwrap()
        };
        save("one", "start");
        save("two", "end");
        save("one", "end");
        save("three", "end");
        drop(store);
        let store = Store::open(&db).unwrap();
        assert_eq!(
            store.read_receipt("one", now).unwrap().as_deref(),
            Some("end")
        );
        assert_eq!(store.read_receipt("two", now).unwrap(), None);
        assert_eq!(store.read_receipt("three", now + 60000).unwrap(), None);
        store
            .connection
            .execute("INSERT INTO deleted_runs(run_id) VALUES ('deleted')", [])
            .unwrap();
        store
            .record_receipt("late", Some("deleted"), "end", now, now + 60000, 2)
            .unwrap();
        assert_eq!(store.read_receipt("late", now).unwrap(), None);
        store.clear().unwrap();
        assert_eq!(store.read_receipt("three", now).unwrap(), None);
    }
}
