//! Bounded operation evidence, independent of Run events and replay.
//! The transport owns the versioned, redacted payload and token validation.
use super::{params, store_write_guard, Connection, OptionalExtension, Store};

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS operation_receipts (
            token TEXT UNIQUE NOT NULL, run_id TEXT, expires INTEGER NOT NULL, payload TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS receipt_expiry ON operation_receipts(expires);
         CREATE INDEX IF NOT EXISTS receipt_run ON operation_receipts(run_id);",
    )?;
    db.execute(
        "DELETE FROM operation_receipts WHERE expires <= ?1",
        [super::now()],
    )?;
    Ok(())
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
        // Replacing the admission gives a long-running operation a fresh
        // eviction position. A concurrent delete must not resurrect a Run.
        let inserted = tx
            .execute(
                "INSERT OR REPLACE INTO operation_receipts(token,run_id,expires,payload)
             SELECT ?1,?2,?3,?4 WHERE NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=?2)",
                params![token, run, expires, payload],
            )
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM operation_receipts WHERE expires <= ?1", [now])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM operation_receipts WHERE rowid <=
             (SELECT rowid FROM operation_receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?1)",
            [capacity],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(inserted == 1)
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
