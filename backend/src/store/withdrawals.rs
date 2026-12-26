//! A live queue mutation cannot be rolled back with a SQLite transaction.
//! Reserve its exact attempt before enqueue and save Pi's proof before applying
//! the business events. A reservation without proof never authorizes a resend.
use super::{now, params, store_write_guard, Connection, OptionalExtension, Store};
use crate::model::RemovedInput;

const PROOF_RETENTION_MS: u64 = 15 * 60 * 1000;

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS pending_queue_withdrawals (
            run_id TEXT NOT NULL, request_id TEXT NOT NULL, node TEXT,
            owner_id TEXT NOT NULL, selected TEXT, through_sequence INTEGER NOT NULL,
            removed TEXT, expires INTEGER,
            PRIMARY KEY (run_id, request_id)
         );
         CREATE INDEX IF NOT EXISTS withdrawal_expiry ON pending_queue_withdrawals(expires)
             WHERE expires IS NOT NULL;",
    )?;
    expire(db, now())
}

// Only an anonymous extension input needs a temporary body. Erase stale
// evidence without erasing the original fence against another clear_queue.
fn expire(db: &Connection, at: u64) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE pending_queue_withdrawals SET removed=NULL, expires=NULL WHERE expires<=?1",
        [at],
    )?;
    Ok(())
}

pub(crate) struct PendingWithdrawal {
    pub(crate) node: Option<String>,
    pub(crate) owner_id: String,
    pub(crate) selected: Option<String>,
    pub(crate) through_sequence: i64,
    pub(crate) removed: Option<Vec<RemovedInput>>,
}

impl Store {
    pub(crate) fn pending_withdrawal(
        &self,
        run: &str,
        request: &str,
    ) -> Result<Option<PendingWithdrawal>, String> {
        let row = self
            .connection
            .query_row(
                "SELECT node, owner_id, selected, through_sequence,
                    CASE WHEN expires IS NULL OR expires>?3 THEN removed END
             FROM pending_queue_withdrawals WHERE run_id=?1 AND request_id=?2",
                params![run, request, now()],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((node, owner_id, selected, through_sequence, evidence)) = row else {
            return Ok(None);
        };
        let removed = evidence
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|e| e.to_string())?;
        Ok(Some(PendingWithdrawal {
            node,
            owner_id,
            selected,
            through_sequence,
            removed,
        }))
    }

    pub(crate) fn reserve_withdrawal(
        &self,
        run: &str,
        request: &str,
        node: Option<&str>,
        owner_id: &str,
        selected: Option<&str>,
        through_sequence: i64,
    ) -> Result<(), String> {
        let _guard = store_write_guard()?;
        self.ensure_not_deleted(run)?;
        expire(&self.connection, now()).map_err(|e| e.to_string())?;
        self.connection
            .execute(
                "INSERT INTO pending_queue_withdrawals
                 (run_id,request_id,node,owner_id,selected,through_sequence)
                 VALUES(?1,?2,?3,?4,?5,?6)",
                params![run, request, node, owner_id, selected, through_sequence],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// A failed lease or enqueue is the only definite non-dispatch.
    pub(crate) fn cancel_unsent_withdrawal(&self, run: &str, request: &str) -> Result<(), String> {
        let _guard = store_write_guard()?;
        self.connection.execute(
            "DELETE FROM pending_queue_withdrawals WHERE run_id=?1 AND request_id=?2 AND removed IS NULL",
            [run, request],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn confirm_withdrawal(
        &self,
        run: &str,
        request: &str,
        removed: &[RemovedInput],
    ) -> Result<(), String> {
        let expires = removed
            .iter()
            .any(|item| matches!(item, RemovedInput::Anonymous(_)))
            .then(|| now().saturating_add(PROOF_RETENTION_MS));
        let payload = serde_json::to_string(removed).map_err(|e| e.to_string())?;
        let _guard = store_write_guard()?;
        let changed = self
            .connection
            .execute(
                "UPDATE pending_queue_withdrawals SET removed=?3, expires=?4
                 WHERE run_id=?1 AND request_id=?2 AND removed IS NULL",
                params![run, request, payload, expires],
            )
            .map_err(|e| e.to_string())?;
        if changed != 1 {
            return Err("Withdrawal is no longer pending".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::RecalledMessage;

    #[test]
    fn expired_queue_proof_preserves_the_fence_and_deletion_forgets_the_run() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        for run in ["deleted", "other"] {
            store
                .reserve_withdrawal(run, "r", Some("task"), "attempt", None, 12)
                .unwrap();
            assert!(store
                .reserve_withdrawal(run, "r", None, "planner", None, 13)
                .is_err());
            store
                .confirm_withdrawal(
                    run,
                    "r",
                    &[RemovedInput::Anonymous(RecalledMessage {
                        text: "private extension input".into(),
                        images: None,
                    })],
                )
                .unwrap();
            assert!(store.confirm_withdrawal(run, "r", &[]).is_err());
            let proof = store.pending_withdrawal(run, "r").unwrap().unwrap();
            assert_eq!(proof.through_sequence, 12);
            assert!(matches!(proof.removed.unwrap().as_slice(),
                [RemovedInput::Anonymous(m)] if m.text == "private extension input"));
        }
        store.delete_run("deleted").unwrap();
        assert!(store.pending_withdrawal("deleted", "r").unwrap().is_none());
        assert!(store.confirm_withdrawal("deleted", "r", &[]).is_err());
        assert!(store
            .reserve_withdrawal("deleted", "r", None, "a", None, 1)
            .is_err());
        store
            .connection
            .execute("UPDATE pending_queue_withdrawals SET expires=1", [])
            .unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        let saved = store.pending_withdrawal("other", "r").unwrap().unwrap();
        assert!(saved.removed.is_none());
        assert!(store
            .reserve_withdrawal("other", "r", None, "a", None, 1)
            .is_err());
        let stored: bool = store
            .connection
            .query_row(
                "SELECT removed IS NOT NULL FROM pending_queue_withdrawals",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!stored);
        store.clear().unwrap();
        assert!(store.pending_withdrawal("other", "r").unwrap().is_none());
    }
}
