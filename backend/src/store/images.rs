//! Run-local content storage for image data shared by routing, queued turns,
//! dispatch receipts and checkpoints. References exist only in SQLite JSON;
//! an ordinary ImageAttachment always carries a string, never a lookup token.
use crate::model::EventKind;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::Value;

#[cfg(test)]
mod tests;

const INLINE_LIMIT: usize = 4096;
pub(super) const REF: &str = "piNImageBlob";

fn digest(data: &str) -> Result<String, String> {
    git2::Oid::hash_object(git2::ObjectType::Blob, data.as_bytes())
        .map(|id| id.to_string())
        .map_err(|e| e.to_string())
}

// Visit only typed attachment slots. In particular, never interpret arbitrary
// JSON in a tool result, graph or user-supplied string as a reference.
fn visit_images(
    value: &mut Value,
    visit: &mut impl FnMut(&mut Value) -> Result<(), String>,
) -> Result<(), String> {
    for field in ["images", "instructionImages"] {
        if let Some(images) = value.get_mut(field).and_then(Value::as_array_mut) {
            for image in images {
                if let Some(data) = image.get_mut("data") {
                    visit(data)?;
                }
            }
        }
    }
    for field in ["messages", "pendingMessages", "feedbackClaims"] {
        if let Some(messages) = value.get_mut(field).and_then(Value::as_array_mut) {
            for message in messages {
                visit_images(message, visit)?;
            }
        }
    }
    if let Some(input) = value.get_mut("planner_cut").and_then(|cut| cut.get_mut("replacement")) {
        visit_images(input, visit)?;
    }
    for field in ["continuation", "feedbackContinuation"] {
        if let Some(feedback) = value.get_mut(field) {
            visit_images(feedback, visit)?;
        }
    }
    if let Some(nodes) = value.get_mut("nodes").and_then(Value::as_object_mut) {
        for node in nodes.values_mut() {
            visit_images(node, visit)?;
        }
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct Blobs(Vec<(String, String)>);

impl Blobs {
    pub(super) fn extract(value: &mut Value) -> Result<Self, String> {
        let mut blobs = Self::default();
        visit_images(value, &mut |slot| {
            if let Value::String(data) = slot {
                if data.len() > INLINE_LIMIT {
                    let key = digest(data)?;
                    blobs.0.push((key.clone(), std::mem::take(data)));
                    *slot = serde_json::json!({(REF): key});
                }
            }
            Ok(())
        })?;
        Ok(blobs)
    }

    pub(super) fn persist(&self, tx: &Transaction<'_>, run: &str) -> rusqlite::Result<()> {
        for (key, data) in &self.0 {
            // Compare before inserting: a duplicate must not allocate or dirty
            // overflow pages, and a collision must never substitute other bytes.
            let matches = tx
                .prepare_cached("SELECT data FROM event_images WHERE run_id=?1 AND digest=?2")?
                .query_row(params![run, key], |row| {
                    Ok(row.get_ref(0)?.as_str()? == data)
                })
                .optional()?;
            match matches {
                Some(true) => continue,
                Some(false) => {
                    return Err(rusqlite::Error::ToSqlConversionFailure(
                        std::io::Error::other("Conflicting stored image data").into(),
                    ))
                }
                None => {
                    tx.prepare_cached(
                        "INSERT INTO event_images(run_id,digest,data) VALUES(?1,?2,?3)",
                    )?
                    .execute(params![run, key, data])?;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn encode(kind: &EventKind) -> Result<(String, Blobs), String> {
    // Preserve the single-pass encoder for everything except image-bearing events.
    let has_images = match kind {
        EventKind::PlannerSteerSubmitted { images, .. }
        | EventKind::Routed { images, .. }
        | EventKind::NodeInputBound { images, .. }
        | EventKind::MergerContinued { images, .. }
        | EventKind::Steered { images, .. }
        | EventKind::NodeMessaged { images, .. }
        | EventKind::Invalidated { images, .. }
        | EventKind::ConversationEdited { images, .. } => images.is_some(),
        EventKind::PlannerConversationEdited { planner_cut: Some(cut), .. } =>
            cut.replacement.as_ref().is_some_and(|input| input.images.is_some()),
        EventKind::FeedbackContinuationQueued { continuation, .. } => continuation.images.is_some(),
        EventKind::QueueWithdrawalRecorded { messages, .. } => {
            messages.iter().any(|m| m.images.is_some())
        }
        _ => false,
    };
    if !has_images {
        return Ok((
            serde_json::to_string(kind).map_err(|e| e.to_string())?,
            Blobs::default(),
        ));
    }
    let mut value = serde_json::to_value(kind).map_err(|e| e.to_string())?;
    let blobs = Blobs::extract(&mut value)?;
    Ok((
        serde_json::to_string(&value).map_err(|e| e.to_string())?,
        blobs,
    ))
}

pub(super) fn restore(
    value: &mut Value,
    source: Option<(&Connection, &str)>,
) -> Result<usize, String> {
    let mut bytes = 0usize;
    visit_images(value, &mut |slot| {
        let Some(key) = slot.get(REF).and_then(Value::as_str) else {
            return Ok(());
        };
        // Sidebar, search and workspace metadata don't need image bodies.
        let Some((db, run)) = source else {
            *slot = Value::String(String::new());
            return Ok(());
        };
        #[cfg(test)]
        super::ACCESS_COUNTS.with_borrow_mut(|counts| counts.image_reads += 1);
        let data: String = db
            .prepare_cached("SELECT data FROM event_images WHERE run_id=?1 AND digest=?2")
            .and_then(|mut q| q.query_row(params![run, key], |row| row.get(0)))
            .map_err(|e| format!("Cannot load stored image: {e}"))?;
        if digest(&data)? != key {
            return Err("Stored image checksum mismatch".into());
        }
        bytes = bytes.saturating_add(data.len());
        *slot = Value::String(data);
        Ok(())
    })?;
    Ok(bytes)
}

pub(super) fn decode(
    payload: &str,
    source: Option<(&Connection, &str)>,
) -> Result<(EventKind, usize), String> {
    // Ordinary and legacy inline events decode directly from borrowed SQLite text.
    match serde_json::from_str(payload) {
        Ok(event) => Ok((event, payload.len())),
        Err(_) if payload.contains(REF) || payload.contains("\"originalGoal\"") => {
            let mut value: Value = serde_json::from_str(payload).map_err(|e| e.to_string())?;
            // Legacy events embedded the Run's opening in every graph. Recover
            // it on creation only; later topology changes don't edit messages.
            if let Some(goal) = value.get_mut("graph").and_then(Value::as_object_mut)
                .and_then(|graph| graph.remove("originalGoal"))
            {
                if value["type"] == "created" && value.get("goal").is_none() {
                    value["goal"] = goal;
                }
            }
            let extra = restore(&mut value, source)?;
            let event = serde_json::from_value(value).map_err(|e| e.to_string())?;
            Ok((event, payload.len().saturating_add(extra)))
        }
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn reduced_event(payload: &str) -> Result<EventKind, String> {
    decode(payload, None).map(|(kind, _)| kind)
}
