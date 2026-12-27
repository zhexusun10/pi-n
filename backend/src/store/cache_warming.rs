//! Out-of-turn usage is independent of transcript offsets and business events.
use super::{store_write_guard, Store};
use crate::model::{CacheWarming, TokenUsage};
use serde_json::Value;
use std::collections::BTreeMap;

fn charge(entry: &Value) -> Option<(&str, TokenUsage)> {
    if entry["type"] != "usage" || entry["kind"] != "cache_warm" {
        return None;
    }
    let id = entry["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128)?;
    let raw = &entry["usage"];
    if !raw.is_object() {
        return None;
    }
    let mut usage = TokenUsage::from_message_usage(raw);
    usage.warming = Some(CacheWarming {
        requests: 1,
        input_tokens: usage
            .input
            .saturating_add(usage.cache_read)
            .saturating_add(usage.cache_write),
        cache_read: usage.cache_read,
        consumed_tokens: usage.consumed_tokens,
        total_tokens: usage.total_tokens,
        cost_usd: raw["cost"]["total"].as_f64().filter(|n| *n >= 0.0),
    });
    Some((id, usage))
}

impl Store {
    pub(crate) fn record_warm_usage(
        &self,
        run: &str,
        session: &str,
        entries: &[Value],
    ) -> Result<bool, String> {
        let charges = entries
            .iter()
            .filter_map(charge)
            .map(|(id, usage)| serde_json::to_string(&usage).map(|json| (id, json)))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        if charges.is_empty() {
            return Ok(false);
        }
        let _guard = store_write_guard()?;
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let mut inserted = 0;
        {
            let mut statement = tx
                .prepare_cached(
                    "INSERT OR IGNORE INTO cache_warm_usage(run_id,session_id,entry_id,usage)
                 SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM events WHERE run_id=?1)
                   AND NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=?1)",
                )
                .map_err(|e| e.to_string())?;
            for (id, payload) in charges {
                inserted += statement
                    .execute([run, session, id, &payload])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(inserted != 0)
    }

    pub(crate) fn warm_usage(&self, run: &str) -> Result<BTreeMap<String, TokenUsage>, String> {
        let mut statement = self.connection.prepare_cached(
            "SELECT session_id,usage FROM cache_warm_usage WHERE run_id=?1 ORDER BY session_id,entry_id"
        ).map_err(|e| e.to_string())?;
        let mut rows = statement.query([run]).map_err(|e| e.to_string())?;
        let mut result = BTreeMap::<String, TokenUsage>::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let session = row.get::<_, String>(0).map_err(|e| e.to_string())?;
            let usage = row.get::<_, String>(1).map_err(|e| e.to_string())?;
            let usage: TokenUsage = serde_json::from_str(&usage).map_err(|e| e.to_string())?;
            result.entry(session).or_default().accumulate(&usage);
        }
        Ok(result)
    }
}
