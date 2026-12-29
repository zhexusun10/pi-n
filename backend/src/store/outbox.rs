//! Durable observers prepare opaque messages before taking the write lock. A
//! message is keyed by its source row, never by a separately allocated cursor.
use super::*;
use rusqlite::types::{ToSqlOutput, ValueRef};

pub(crate) trait Producer: Send {
    fn prepare(&self, state: &Snapshot, kinds: &[EventKind]) -> Result<Vec<Message>, String>;
    fn committed(&self, topic: &str);
}

pub(crate) struct Message {
    pub index: usize,
    pub topic: &'static str,
    pub payload: String,
    /// Coalesce provisional evidence, but never supersede a sealed delivery.
    pub replace_pending: bool,
}

impl Message {
    pub(super) fn insert(
        &self,
        tx: &rusqlite::Transaction<'_>,
        run: &str,
        seq: i64,
    ) -> Result<(), String> {
        if self.replace_pending {
            tx.execute(
                "DELETE FROM event_outbox WHERE run_id=?1 AND topic=?2 AND seal IS NULL
                 AND NOT EXISTS (SELECT 1 FROM outbox_pending_seals s
                    WHERE s.run_id=?1 AND s.topic=?2 AND s.sequence=event_outbox.sequence)",
                params![run, self.topic],
            )
            .map_err(|e| e.to_string())?;
        }
        let inserted = tx.execute(
            "INSERT INTO event_outbox(run_id,topic,sequence,payload) VALUES(?1,?2,?3,?4)",
            params![run, self.topic, seq, self.payload],
        )
        .map_err(|e| e.to_string())?;
        if inserted != 1 {
            return Err("Outbox message was not inserted".into());
        }
        Ok(())
    }
}

pub(crate) struct Delivery {
    topic: String,
    // Decode only after materializing the batch. One invalid UTF-8 field
    // must be quarantinable by its exact SQLite key, not abort the query.
    pub run: Vec<u8>,
    pub run_is_blob: bool,
    pub sequence: i64,
    pub payload: Vec<u8>,
    pub seal: Vec<u8>,
    pub pending_seal: bool,
    attempts: u32,
}

impl Delivery {
    // SQLite distinguishes TEXT and BLOB even when their bytes are identical.
    // Bind the original storage class without decoding potentially invalid UTF-8.
    fn run_key(&self) -> ToSqlOutput<'_> {
        ToSqlOutput::Borrowed(if self.run_is_blob {
            ValueRef::Blob(&self.run)
        } else {
            ValueRef::Text(&self.run)
        })
    }
}

impl Store {
    /// The watcher uses its own connection, never a Run's projection lock.
    pub(crate) fn open_outbox(path: &Path) -> Result<Self, String> {
        Self::open_existing(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
    }

    pub(crate) fn unsealed(&self, topic: &str) -> Result<Vec<(String, i64)>, String> {
        let mut q = self
            .connection
            .prepare(
                "SELECT CAST(t.run_id AS BLOB),t.sequence FROM event_outbox t
             WHERE t.topic=?1 AND typeof(t.run_id)='text' AND t.seal IS NULL AND NOT EXISTS (
                SELECT 1 FROM outbox_pending_seals s WHERE s.run_id=t.run_id
                AND s.topic=t.topic AND s.sequence=t.sequence) ORDER BY t.sequence",
            )
            .map_err(|e| e.to_string())?;
        let rows = q
            .query_map([topic], |r| {
                Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut runs = Vec::new();
        for row in rows {
            let (key, seq) = row.map_err(|e| e.to_string())?;
            match String::from_utf8(key) {
                Ok(run) => runs.push((run, seq)),
                Err(_) => eprintln!("Cannot recover outbox sequence {seq}: invalid Run identity"),
            }
        }
        Ok(runs)
    }

    pub(crate) fn provisional(
        &self,
        run: &str,
        topic: &str,
    ) -> Result<Option<(i64, Vec<u8>)>, String> {
        self.connection
            .query_row(
                "SELECT t.sequence,CAST(t.payload AS BLOB) FROM event_outbox t
             WHERE t.run_id=?1 AND t.topic=?2 AND t.seal IS NULL AND NOT EXISTS (
                SELECT 1 FROM outbox_pending_seals s WHERE s.run_id=t.run_id
                AND s.topic=t.topic AND s.sequence=t.sequence) ORDER BY t.sequence DESC LIMIT 1",
                params![run, topic],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    /// A live owner can freeze a seal while startup recovery replays history.
    /// Only resolve the original sequence if it is still provisional.
    pub(crate) fn resolve_outbox(
        &self,
        run: &str,
        topic: &str,
        seq: i64,
        seal: Option<&str>,
    ) -> Result<bool, String> {
        let _guard = store_write_guard()?;
        let Some(seal) = seal else {
            self.connection.execute(
                "DELETE FROM event_outbox WHERE run_id=?1 AND topic=?2 AND sequence=?3 AND seal IS NULL
                 AND NOT EXISTS (SELECT 1 FROM outbox_pending_seals
                    WHERE run_id=?1 AND topic=?2 AND sequence=?3)",
                params![run, topic, seq],
            ).map_err(|e| e.to_string())?;
            return Ok(false);
        };
        match self.connection.execute(
            "UPDATE event_outbox SET seal=?4 WHERE run_id=?1 AND topic=?2 AND sequence=?3 AND seal IS NULL
             AND NOT EXISTS (SELECT 1 FROM outbox_pending_seals
                WHERE run_id=?1 AND topic=?2 AND sequence=?3)",
            params![run, topic, seq, seal],
        ) {
            Ok(n) => Ok(n != 0),
            Err(error) => {
                // Freeze status and the log boundary before releasing the Run.
                // A later turn may coalesce ordinary candidates but cannot
                // replace this one. Never rebuild its seal from a newer state.
                self.connection.execute(
                    "INSERT OR IGNORE INTO outbox_pending_seals(run_id,topic,sequence,seal)
                     SELECT run_id,topic,sequence,?4 FROM event_outbox
                     WHERE run_id=?1 AND topic=?2 AND sequence=?3 AND seal IS NULL",
                    params![run, topic, seq, seal],
                ).map_err(|save| format!("{error}; cannot queue seal retry: {save}"))?;
                Err(format!("{error}; queued seal retry for {run}:{seq}"))
            }
        }
    }

    /// Retry through the same ordered, backoff-controlled delivery path as
    /// receiver and ACK errors. A concurrent deletion wins over the retry.
    pub(crate) fn retry_seal(&self, item: &Delivery) -> Result<bool, String> {
        let _guard = store_write_guard()?;
        self.connection
            .execute(
                "UPDATE event_outbox SET seal=CAST(?4 AS TEXT)
             WHERE run_id=?1 AND topic=?2 AND sequence=?3 AND seal IS NULL",
                params![item.run_key(), item.topic, item.sequence, item.seal],
            )
            .map(|n| n != 0)
            .map_err(|e| e.to_string())
    }

    pub(crate) fn deliveries(&self, topic: &str, limit: usize) -> Result<Vec<Delivery>, String> {
        // A retry fences its own Run only. Filter before LIMIT so a large
        // stalled backlog cannot hide work from other Runs. A NULL deadline
        // permanently quarantines that row, not subsequent independent turns.
        let mut q = self
            .connection
            .prepare_cached(
                "SELECT CAST(t.run_id AS BLOB),t.sequence,CAST(t.payload AS BLOB),
                    CAST(COALESCE(t.seal,s.seal) AS BLOB),COALESCE(f.attempts,0),t.seal IS NULL,
                    typeof(t.run_id)='blob'
             FROM event_outbox t LEFT JOIN outbox_faults f USING(run_id,topic,sequence)
             LEFT JOIN outbox_pending_seals s USING(run_id,topic,sequence)
             WHERE t.topic=?1 AND (t.seal IS NOT NULL OR s.seal IS NOT NULL)
               AND (f.attempts IS NULL OR f.next_retry_at IS NOT NULL)
               AND NOT EXISTS (SELECT 1 FROM outbox_faults b
                   WHERE b.run_id=t.run_id AND b.topic=t.topic AND b.sequence<=t.sequence
                     AND b.next_retry_at>?3)
             ORDER BY t.sequence LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = q
            .query_map(params![topic, limit, now()], |r| {
                Ok(Delivery {
                    topic: topic.to_owned(),
                    run: r.get(0)?,
                    sequence: r.get(1)?,
                    payload: r.get(2)?,
                    seal: r.get(3)?,
                    attempts: r.get(4)?,
                    pending_seal: r.get(5)?,
                    run_is_blob: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    pub(crate) fn next_outbox_retry(&self) -> Result<Option<std::time::Duration>, String> {
        let deadline: Option<u64> = self
            .connection
            .query_row("SELECT MIN(next_retry_at) FROM outbox_faults", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        Ok(deadline
            .map(|at| std::time::Duration::from_millis(at.saturating_sub(now()).min(60_000))))
    }

    /// The original row is retained for diagnosis and removed with Run history.
    /// Retire a poisoned turn's causes atomically; never inherit them on the
    /// next human turn, or discard the causes of a retryable delivery.
    pub(crate) fn delivery_failed(
        &self,
        item: &Delivery,
        context: &str,
        error: &str,
        permanent: bool,
    ) -> Result<(), String> {
        let retry_at = (!permanent).then(|| now() + (1000u64 << item.attempts.min(6)).min(60_000));
        let _guard = store_write_guard()?;
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let changed = tx
            .execute(
                "INSERT INTO outbox_faults(run_id,topic,sequence,attempts,next_retry_at,last_error)
             SELECT run_id,topic,sequence,1,?4,?5 FROM event_outbox
             WHERE run_id=?1 AND topic=?2 AND sequence=?3
             ON CONFLICT(run_id,topic,sequence) DO UPDATE SET attempts=attempts+1,
                 next_retry_at=excluded.next_retry_at,last_error=excluded.last_error",
                params![item.run_key(), item.topic, item.sequence, retry_at, error],
            )
            .map_err(|e| e.to_string())?;
        if permanent && changed != 0 {
            tx.execute(
                "DELETE FROM event_outbox WHERE run_id=?1 AND topic=?2 AND sequence<=?3",
                params![item.run_key(), context, item.sequence],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub(crate) fn context_through(
        &self,
        item: &Delivery,
        topic: &str,
    ) -> Result<Option<Vec<Vec<u8>>>, String> {
        // A delete/clear may have won since the batch was read. Never deliver
        // its stale copy with the context silently stripped.
        let mut q = self
            .connection
            .prepare_cached(
                "SELECT CAST(c.payload AS BLOB) FROM event_outbox t LEFT JOIN event_outbox c
                 ON c.run_id=t.run_id AND c.topic=?2 AND c.sequence<=t.sequence
                 WHERE t.run_id=?1 AND t.topic=?4 AND t.sequence=?3 AND t.seal IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = q
            .query(params![item.run_key(), topic, item.sequence, item.topic])
            .map_err(|e| e.to_string())?;
        let mut context = None;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let values = context.get_or_insert_with(Vec::new);
            if let Some(value) = row
                .get::<_, Option<Vec<u8>>>(0)
                .map_err(|e| e.to_string())?
            {
                values.push(value);
            }
        }
        Ok(context)
    }

    /// Only acknowledge after the receiver has committed its deduplication key
    /// and queue. Inputs for a later turn can already be present by then.
    pub(crate) fn acknowledge(&self, item: &Delivery, context: &str) -> Result<(), String> {
        let _guard = store_write_guard()?;
        self.connection.execute(
            "DELETE FROM event_outbox WHERE run_id=?1 AND ((topic=?2 AND sequence=?3) OR (topic=?4 AND sequence<=?3))",
            params![item.run_key(), item.topic, item.sequence, context],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }
}
