use crate::{api_contract::SnapshotDelta, snapshot_view::BrowserBase};
use serde_json::Value;

/// Deltas describe a browser projection, never persisted events or reducer input.
/// A changed historical prefix falls back to the full authoritative projection.
pub(super) fn between(
    base_version: &str,
    version: &str,
    base: &BrowserBase,
    next: &Value,
) -> Option<SnapshotDelta> {
    let next = next.as_object()?;
    // afterSequence addresses only visible events. Hidden receipts can
    // advance decisions without appending any of those events.
    let cursor = base.get("eventCursor")?.as_i64()?;
    if base.get("runId") != next.get("runId") || cursor > next.get("eventCursor")?.as_i64()? {
        return None;
    }
    let old_events = base.get("events")?.as_array()?;
    let new_events = next.get("events")?.as_array()?;
    let after_sequence = old_events.last().map_or(Some(0), |e| e["sequence"].as_i64())?;
    if !new_events.starts_with(old_events)
        || new_events.get(old_events.len()).is_some_and(|e| {
            e["sequence"].as_i64().is_none_or(|seq| seq <= cursor)
        })
    {
        return None;
    }
    let delta = SnapshotDelta {
        base_version: base_version.into(),
        version: version.into(),
        set: next
            .iter()
            .filter(|(key, value)| key.as_str() != "events" && !base.matches_field(key, value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
        removed: base.metadata.as_object()?
            .keys()
            .filter(|key| !next.contains_key(*key))
            .cloned()
            .collect(),
        after_sequence,
        events: new_events[old_events.len()..].to_vec(),
        execution_updates: None,
    };
    Some(delta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn browser_delta_preserves_deletions_and_event_prefix_and_skips_unchanged_graph() {
        let graph = "x".repeat(4000);
        let base = json!({"runId":"run", "graph":graph, "phase":"running", "old":true, "eventCursor":3,
            "events":[{"sequence":2,"type":"started"}]});
        let next = json!({"runId":"run", "graph":graph, "phase":"completed", "new":null, "eventCursor":4,
            "events":[{"sequence":2,"type":"started"},{"sequence":4,"type":"finished"}]});
        let projection = BrowserBase::new(std::sync::Arc::new(base.clone()));
        let delta = between("epoch:1", "epoch:2", &projection, &next).unwrap();
        assert_eq!(delta.after_sequence, 2);
        assert_eq!(delta.removed, ["old"]);
        assert!(!delta.set.contains_key("graph"));
        let mut applied = base.clone();
        for key in &delta.removed {
            applied.as_object_mut().unwrap().remove(key);
        }
        for (key, value) in delta.set {
            applied[&key] = value;
        }
        applied["events"]
            .as_array_mut()
            .unwrap()
            .extend(delta.events);
        assert_eq!(applied, next);
        let mut rewritten = next.clone();
        rewritten["events"][1]["sequence"] = json!(3);
        assert!(between("1", "2", &projection, &rewritten).is_none());
        rewritten["events"] = base["events"].clone();
        rewritten["eventCursor"] = json!(2);
        assert!(between("1", "2", &projection, &rewritten).is_none());
        rewritten = next.clone();
        rewritten["events"][0]["type"] = json!("changed");
        assert!(between("1", "2", &projection, &rewritten).is_none());
        rewritten["runId"] = json!("other");
        assert!(between("1", "2", &projection, &rewritten).is_none());
    }
}
