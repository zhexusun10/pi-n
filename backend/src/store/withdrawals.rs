//! A live queue mutation cannot be rolled back with a SQLite transaction.
//! Reserve its exact attempt before enqueue and save Pi's proof before applying
//! the business events. A reservation without proof never authorizes a resend.
use super::{now, params, store_write_guard, Connection, OptionalExtension, Store};
use crate::model::{DeliveryTarget, RemovedInput, Snapshot};

const PROOF_RETENTION_MS: u64 = 15 * 60 * 1000;

pub(super) fn initialize(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE pending_queue_withdrawals (
            run_id TEXT NOT NULL, request_id TEXT NOT NULL, node TEXT,
            owner_id TEXT NOT NULL, selected TEXT, through_sequence INTEGER NOT NULL,
            removed TEXT, expires INTEGER,
            PRIMARY KEY (run_id, request_id)
         );
         CREATE INDEX withdrawal_expiry ON pending_queue_withdrawals(expires)
             WHERE expires IS NOT NULL;",
    )
}

// Only an anonymous extension input needs a temporary body. Erase stale
// evidence without erasing the original fence against another clear_queue.
pub(super) fn expire(db: &Connection, at: u64) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE pending_queue_withdrawals SET removed=NULL, expires=NULL WHERE expires<=?1",
        [at],
    )?;
    Ok(())
}

#[derive(serde::Serialize)]
pub(crate) struct PendingWithdrawal {
    run: String,
    request: String,
    pub(crate) node: Option<String>,
    pub(crate) owner_id: String,
    pub(crate) selected: Option<String>,
    pub(crate) through_sequence: i64,
    expires: Option<u64>,
    #[serde(skip)]
    proof: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    removed: Vec<RemovedInput>,
    binding: String,
}

impl PendingWithdrawal {
    // A consistency check, not authentication of arbitrary SQLite writers.
    // Keep only IDs for tagged entries, but include the original admissions
    // (including images) when comparing the proof after a restart.
    fn binding(&self, state: &Snapshot, removed: &[RemovedInput]) -> Result<String, String> {
        let target = match self.node {
            Some(_) => DeliveryTarget::Execution(self.owner_id.as_str()),
            None => DeliveryTarget::Planner(self.owner_id.as_str()),
        };
        if self.run != state.run_id || self.selected.as_ref().is_some_and(|id| {
            !matches!(removed, [RemovedInput::Request(actual)] if actual == id)
        }) {
            return Err("Mismatched withdrawal proof".into());
        }
        let admissions = state.withdrawal_admissions(
            target, self.node.as_deref(), self.through_sequence, removed,
        ).ok_or("Conflicting queue withdrawal evidence")?;
        let bytes = serde_json::to_vec(&(self, removed, admissions)).map_err(|e| e.to_string())?;
        git2::Oid::hash_object(git2::ObjectType::Blob, &bytes)
            .map(|id| id.to_string())
            .map_err(|e| e.to_string())
    }

    pub(crate) fn verified(mut self, state: &Snapshot) -> Result<(Vec<RemovedInput>, WithdrawalSeal), String> {
        let payload = self.proof.take().ok_or(
            "Pi may have cleared this queue. Check the conversation before starting a new withdrawal.",
        )?;
        let proof: Proof = serde_json::from_str(&payload)
            .map_err(|error| format!("Unsupported withdrawal proof: {error}"))?;
        if self.binding(state, &proof.removed)? != proof.binding {
            return Err("Mismatched withdrawal proof".into());
        }
        Ok((proof.removed, self.seal(payload)))
    }

    fn seal(&self, payload: String) -> WithdrawalSeal {
        WithdrawalSeal {
            through: self.through_sequence, expires: self.expires, payload,
            lost: std::cell::Cell::new(false),
        }
    }

    #[cfg(test)]
    pub(crate) fn has_proof(&self) -> bool {
        self.proof.is_some()
    }
}

// Carry the exact verified row into the event transaction. Mere presence
// of a non-null proof cannot authorize consumption after replacement.
pub(crate) struct WithdrawalSeal {
    through: i64,
    expires: Option<u64>,
    payload: String,
    lost: std::cell::Cell<bool>,
}

const LOST: &str = "Withdrawal proof expired or no longer pending";

impl WithdrawalSeal {
    pub(crate) fn proof_lost(&self) -> bool { self.lost.get() }

    pub(super) fn retire(
        &self, db: &Connection, run: &str, request: &str, node: Option<&str>,
        owner: &str, selected: Option<&str>,
    ) -> Result<(), String> {
        let changed = db.execute(
            "DELETE FROM pending_queue_withdrawals
             WHERE run_id=?1 AND request_id=?2 AND node IS ?3
               AND owner_id=?4 AND selected IS ?5 AND through_sequence=?6
               AND removed=?7 AND expires IS ?8 AND (expires IS NULL OR expires>?9)",
            params![run, request, node, owner, selected, self.through, self.payload, self.expires, now()],
        ).map_err(|e| e.to_string())?;
        if changed != 1 {
            self.lost.set(true);
            return Err(LOST.into());
        }
        Ok(())
    }
}

impl Store {
    pub(crate) fn pending_withdrawal(
        &self,
        run: &str,
        request: &str,
    ) -> Result<Option<PendingWithdrawal>, String> {
        self.pending_withdrawal_at(run, request, now())
    }

    fn pending_withdrawal_at(
        &self,
        run: &str,
        request: &str,
        at: u64,
    ) -> Result<Option<PendingWithdrawal>, String> {
        self.connection.query_row(
            "SELECT node, owner_id, selected, through_sequence, expires,
                    CASE WHEN expires IS NULL OR expires>?3 THEN removed END
             FROM pending_queue_withdrawals WHERE run_id=?1 AND request_id=?2",
            params![run, request, at],
            |row| {
                // A missing proof still fences this request. Unsupported data
                // is not a license to resend or to publish an empty success.
                let evidence: Option<String> = row.get(5)?;
                Ok(PendingWithdrawal {
                    run: run.into(),
                    request: request.into(),
                    node: row.get(0)?,
                    owner_id: row.get(1)?,
                    selected: row.get(2)?,
                    through_sequence: row.get(3)?,
                    expires: row.get(4)?,
                    proof: evidence,
                })
            },
        ).optional().map_err(|e| e.to_string())
    }

    pub(crate) fn reserve_withdrawal(
        &self,
        run: &str,
        request: &str,
        node: Option<&str>,
        owner_id: &str,
        selected: Option<&str>,
        through_sequence: i64,
    ) -> Result<PendingWithdrawal, String> {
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
        Ok(PendingWithdrawal {
            run: run.into(),
            request: request.into(),
            node: node.map(str::to_owned),
            owner_id: owner_id.into(),
            selected: selected.map(str::to_owned),
            through_sequence,
            expires: None,
            proof: None,
        })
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
        mut intent: PendingWithdrawal,
        state: &Snapshot,
        removed: Vec<RemovedInput>,
    ) -> Result<(Vec<RemovedInput>, WithdrawalSeal), String> {
        intent.expires = removed.iter()
            .any(|item| matches!(item, RemovedInput::Anonymous(_)))
            .then(|| now().saturating_add(PROOF_RETENTION_MS));
        let binding = intent.binding(state, &removed)?;
        let proof = Proof { removed, binding };
        let payload = serde_json::to_string(&proof).map_err(|e| e.to_string())?;
        let _guard = store_write_guard()?;
        let changed = self.connection.execute(
            "UPDATE pending_queue_withdrawals SET removed=?3, expires=?4
             WHERE run_id=?1 AND request_id=?2 AND removed IS NULL
               AND node IS ?5 AND owner_id=?6 AND selected IS ?7 AND through_sequence=?8",
            params![intent.run, intent.request, payload, intent.expires, intent.node,
                intent.owner_id, intent.selected, intent.through_sequence],
        ).map_err(|e| e.to_string())?;
        if changed != 1 {
            return Err(LOST.into());
        }
        Ok((proof.removed, intent.seal(payload)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::RecalledMessage;

    #[test]
    fn unsupported_withdrawal_proof_keeps_the_original_fence() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let state = Snapshot { run_id: "run".into(), ..Default::default() };
        store.reserve_withdrawal("run", "request", None, "owner", None, 1).unwrap();
        store.connection.execute("UPDATE pending_queue_withdrawals SET removed='[]'", []).unwrap();
        let saved = store.pending_withdrawal("run", "request").unwrap().unwrap();
        assert!(saved.verified(&state).err().unwrap().contains("Unsupported withdrawal proof"));
        assert!(store.reserve_withdrawal("run", "request", None, "owner", None, 1).is_err());
        let raw = store.pending_withdrawal("run", "request").unwrap().unwrap().proof;
        assert_eq!(raw.as_deref(), Some("[]"));
    }

    #[test]
    fn expired_queue_proof_preserves_the_fence_and_deletion_forgets_the_run() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        for run in ["deleted", "other"] {
            let state = Snapshot { run_id: run.into(), ..Default::default() };
            let intent = store
                .reserve_withdrawal(run, "r", Some("task"), "attempt", None, 12)
                .unwrap();
            assert!(store
                .reserve_withdrawal(run, "r", None, "planner", None, 13)
                .is_err());
            store
                .confirm_withdrawal(
                    intent,
                    &state,
                    vec![RemovedInput::Anonymous(RecalledMessage {
                        text: "private extension input".into(),
                        images: None,
                    })],
                )
                .unwrap();
            let prior = store.pending_withdrawal(run, "r").unwrap().unwrap();
            assert!(store.confirm_withdrawal(prior, &state, vec![]).is_err());
            let proof = store.pending_withdrawal(run, "r").unwrap().unwrap();
            let expiry = proof.expires.unwrap();
            for at in [expiry - 1, expiry, expiry + 1] {
                let saved = store.pending_withdrawal_at(run, "r", at).unwrap().unwrap();
                assert_eq!(saved.verified(&state).is_ok(), at < expiry);
            }
            assert_eq!(proof.through_sequence, 12);
            assert!(matches!(proof.verified(&state).unwrap().0.as_slice(),
                [RemovedInput::Anonymous(m)] if m.text == "private extension input"));
        }
        let deleted = store.pending_withdrawal("deleted", "r").unwrap().unwrap();
        // Swap the anonymous body and its expiry into an otherwise identical
        // intent. Even an exact request/attempt match is not a Run binding.
        store.connection.execute_batch(
            "UPDATE pending_queue_withdrawals SET (removed,expires)=(
                SELECT removed,expires FROM pending_queue_withdrawals WHERE run_id='deleted'
             ) WHERE run_id='other';"
        ).unwrap();
        let other = store.pending_withdrawal("other", "r").unwrap().unwrap();
        let mut state = Snapshot { run_id: "other".into(), ..Default::default() };
        assert!(other.verified(&state).is_err());
        store.delete_run("deleted").unwrap();
        assert!(store.pending_withdrawal("deleted", "r").unwrap().is_none());
        state.run_id = "deleted".into();
        assert!(store.confirm_withdrawal(deleted, &state, vec![]).is_err());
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
        assert!(!saved.has_proof());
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
