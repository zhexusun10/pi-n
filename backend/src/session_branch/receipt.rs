//! One proof for every Pi writer. Prefix entries prove parent links, never
//! delivery. Only the exact, unique receipt in the bound dispatch can
//! authorize continuation, and it must still be an ancestor of the tip.
use super::{entry::{Input, Row}, read_session_entry, topology::Topology};
use crate::model::{PlannerChannel, PlannerDispatch};
use std::{io::BufRead, sync::Arc};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TurnReceipt<'a> {
    Node(&'a str),
    NativeNode(&'a str),
    Feedback(&'a str),
    Planner(&'a str, PlannerChannel),
    Merger(&'a str),
}

impl<'a> TurnReceipt<'a> {
    fn id(self) -> &'a str {
        match self {
            Self::Node(id) | Self::NativeNode(id) | Self::Feedback(id)
            | Self::Planner(id, _) | Self::Merger(id) => id,
        }
    }

    /// An edit can target an old turn. Later dispatches may have receipts
    /// of their own, but cannot supply or repeat this turn's identity.
    pub(super) fn select_for_edit(
        self, row: &Row<'_>, cursor: u64, start: u64, end: u64, found: bool,
    ) -> Result<bool, String> {
        if !at_or_after_cursor(start, end, cursor)? { return Ok(false); }
        let receipt = row.receipt_id()?;
        if found {
            if receipt == Some(self.id()) { return Err("Duplicate Pi turn receipt".into()); }
            return Ok(false);
        }
        if receipt.is_none() && row.startup_metadata() { return Ok(false); }
        self.verify(receipt, row.input)?;
        Ok(true)
    }

    fn verify(self, receipt: Option<&str>, input: Input) -> Result<(), String> {
        if receipt != Some(self.id()) || !self.accepts(input) {
            return Err("Pi receipt does not match the bound turn".into());
        }
        Ok(())
    }

    fn accepts(self, input: Input) -> bool {
        matches!((self, input),
            (Self::NativeNode(_) | Self::Planner(_, PlannerChannel::Prepared), Input::Native | Input::User)
            | (Self::Node(_) | Self::Merger(_) | Self::Planner(_, PlannerChannel::User), Input::User)
            | (Self::Planner(_, PlannerChannel::Rework), Input::Rework)
            | (Self::Planner(_, PlannerChannel::Review), Input::Review)
            | (Self::Feedback(_), Input::Feedback))
    }
}

// Inherited entries are not receipts for this dispatch, even when a copied
// branch contains an equal tag. A cursor can never split a JSONL entry.
fn at_or_after_cursor(start: u64, end: u64, cursor: u64) -> Result<bool, String> {
    if start < cursor && cursor < end { return Err("Invalid Pi input boundary".into()); }
    Ok(start >= cursor)
}

pub(crate) fn turn_receipt(
    reader: &mut impl BufRead, expected: Option<TurnReceipt<'_>>, cursor: u64,
) -> Result<bool, String> {
    inspect(reader, Some((cursor, expected)), None, &[])
}

/// The transfer is an immutable history anchor, not a receipt for a later
/// Planner attempt. When both are present they must survive on the same path.
#[derive(Default)]
pub(crate) struct PlannerOpening {
    pub dispatch: Option<PlannerDispatch>,
    pub transfer: Option<String>,
    /// A fresh review checks an earlier graph commit. Failed attempts can
    /// append to its session without replacing that commit.
    pub aborted: Vec<PlannerDispatch>,
}

impl PlannerOpening {
    /// Continue must prove the selected input itself, not a historical
    /// graph anchor followed by other dispatches.
    pub(crate) fn for_continuation(self, dispatch: PlannerDispatch) -> Self {
        Self { dispatch: Some(dispatch), transfer: self.transfer, aborted: Vec::new() }
    }
}

pub(crate) fn planner_input_received(
    reader: &mut impl BufRead, opening: &PlannerOpening, inherited: Option<u64>,
) -> Result<bool, String> {
    let transfer = match opening.transfer.as_deref() {
        Some(id) => Some((id, inherited.ok_or("Missing inherited Planner boundary")?)),
        None => None,
    };
    let Some(dispatch) = opening.dispatch else {
        return if transfer.is_some() { inspect(reader, None, transfer, &[]) } else { Ok(false) };
    };
    let id = dispatch.turn_id.to_string();
    let claim = TurnReceipt::Planner(&id, dispatch.channel);
    inspect(reader, Some((dispatch.session_bytes, Some(claim))), transfer, &opening.aborted)
}

fn inspect(
    reader: &mut impl BufRead,
    claim: Option<(u64, Option<TurnReceipt<'_>>)>,
    transfer: Option<(&str, u64)>,
    aborted: &[PlannerDispatch],
) -> Result<bool, String> {
    let mut later = aborted.iter().peekable();
    let mut pending = None;
    let mut line = String::new();
    let mut tree = Topology::<Arc<str>>::default();
    let mut offset = 0u64;
    let mut opening = None;
    let mut checkpoint = None;
    while let Some((row, bytes)) = read_session_entry(reader, &mut line)? {
        let position = tree.entries.len();
        let link = tree.push(&row)?;
        if let Some((reply, count)) = transfer {
            if row.id == reply && row.completed_reply() && link.previous_input.is_some()
                && (position as u64) < count
            {
                checkpoint = Some(position);
            }
        }
        let Some((cursor, expected)) = claim else { continue };
        let start = offset;
        offset = offset.checked_add(bytes as u64).ok_or("Invalid Pi input boundary")?;
        let receipt = row.receipt_id()?;
        if !at_or_after_cursor(start, offset, cursor)? { continue; }
        if transfer.is_some_and(|(_, count)| (position as u64) < count) {
            return Err("Planner input overlaps inherited history".into());
        }
        // A later dispatch may have failed before writing anything. At a
        // shared cursor only the last attempt can own the next receipt.
        while let Some(dispatch) = later.next_if(|d| d.session_bytes <= start) {
            if dispatch.session_bytes != start || opening.is_none() {
                return Err("Invalid later Planner input boundary".into());
            }
            pending = Some(dispatch);
        }
        if receipt.is_none() && row.startup_metadata() {
            continue;
        }
        let Some(expected) = expected else { return Ok(true) };
        if opening.is_none() {
            expected.verify(receipt, row.input)?;
            opening = Some(position);
        } else if let Some(id) = receipt {
            let dispatch = pending.take().ok_or("Multiple Pi opening receipts after the input boundary")?;
            if id == expected.id() || id != dispatch.turn_id.to_string()
                || !TurnReceipt::Planner(id, dispatch.channel).accepts(row.input)
            {
                return Err("Pi receipt does not match the later Planner dispatch".into());
            }
        } else {
            pending = None;
        }
    }
    if claim.is_some_and(|(cursor, _)| cursor > offset)
        || later.any(|d| d.session_bytes != offset)
    {
        return Err("Pi session truncated before the input boundary".into());
    }
    tree.mark_active();
    if let Some((_, count)) = transfer {
        if count > tree.entries.len() as u64 || checkpoint.is_none_or(|i| !tree.entries[i].active) {
            return Ok(false);
        }
    }
    let Some(opening) = opening else { return Ok(claim.is_none()) };
    if !tree.entries[opening].active {
        return Err("The Pi turn receipt is no longer on the active branch".into());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_receipt_cannot_erase_a_cycle_or_reuse_a_startup_id() {
        use serde_json::json;
        let setup = json!({"id":"setup","parentId":null,"type":"session_info"});
        let reply = json!({"id":"reply","parentId":"turn","type":"message","message":{"role":"assistant"}});
        for (id, parent) in [("turn", "turn"), ("turn", "reply"), ("setup", "setup")] {
            let row = json!({"id":id,"parentId":parent,"type":"message",
                "message":{"role":"user","piNTurnId":"one"}});
            let mut log = format!("{setup}\n{row}\n");
            if id == "turn" { log.push_str(&format!("{reply}\n")); }
            assert!(turn_receipt(&mut log.as_bytes(), Some(TurnReceipt::Node("one")), 0).is_err(), "{id} -> {parent}");
        }
    }

    #[test]
    fn a_receipt_can_follow_startup_but_cannot_define_its_external_parent() {
        use serde_json::json;
        let expected = Some(TurnReceipt::Node("one"));
        let setup = json!({"id":"setup","parentId":"prior","type":"session_info"});
        let user = json!({"id":"u","parentId":"setup","type":"message",
            "message":{"role":"user","piNTurnId":"one"}});
        let prefix = format!("{}\n", json!({"type":"session_info","id":"prior","parentId":null}));
        let cursor = prefix.len() as u64;
        let body = format!("{prefix}{setup}\n{user}\n");
        assert_eq!(turn_receipt(&mut body.as_bytes(), expected, cursor), Ok(true));
        assert!(turn_receipt(&mut body.as_bytes(), expected, cursor - 1).is_err());
        let unknown = body.replacen("\"id\":\"prior\"", "\"id\":\"missing\"", 1);
        assert!(turn_receipt(&mut unknown.as_bytes(), expected, cursor + 2).is_err());
        let cycle = json!({"id":"prior","parentId":"u","type":"session_info"});
        assert!(turn_receipt(&mut format!("{body}{cycle}\n").as_bytes(), expected, cursor).is_err());
    }

    #[test]
    fn transferred_history_requires_the_selected_completed_reply_in_the_active_prefix() {
        use serde_json::json;
        let opening = PlannerOpening { transfer: Some("selected".into()), ..Default::default() };
        let input = json!({"type":"custom_message","id":"call","parentId":null,"customType":"ext",
            "content":"private","display":false,"piNCustomTurnId":"one"});
        let reply = json!({"type":"message","id":"selected","parentId":"call",
            "message":{"role":"assistant","stopReason":"stop"}});
        let mut next = json!({"type":"message","id":"next","parentId":"selected",
            "message":{"role":"user","content":"new question"}});
        let received = |reply: &serde_json::Value, next: &serde_json::Value, count| {
            let body = format!("{input}\n{reply}\n{next}\n");
            planner_input_received(&mut body.as_bytes(), &opening, count) == Ok(true)
        };
        assert!(received(&reply, &next, Some(2)));
        for count in [None, Some(1), Some(4)] {
            assert!(!received(&reply, &next, count));
        }
        for reason in ["aborted", "error", "toolUse"] {
            let mut failed = reply.clone();
            failed["message"]["stopReason"] = json!(reason);
            assert!(!received(&failed, &next, Some(2)));
        }
        next["parentId"] = json!("call");
        assert!(!received(&reply, &next, Some(2)));
    }

    #[test]
    fn planner_recovery_requires_a_real_input_on_the_current_path() {
        use serde_json::json;
        let prompt = json!({"type":"message","id":"prompt","parentId":null,
            "message":{"role":"user","content":"discarded"}});
        let review = json!({"type":"message","id":"review","parentId":null,
            "message":{"role":"user","piNPlannerContext":{"kind":"review"},"content":"internal"}});
        let reset = json!({"type":"session_info","id":"other","parentId":null});
        for channel in [PlannerChannel::User, PlannerChannel::Prepared] {
            let opening = PlannerOpening { aborted: vec![], transfer: None, dispatch: Some(PlannerDispatch {
                turn_id: uuid::Uuid::new_v4(), channel, session_bytes: 0,
            }) };
            for body in [format!("{prompt}\n{reset}\n"), format!("{review}\n")] {
                assert_ne!(planner_input_received(&mut body.as_bytes(), &opening, None), Ok(true));
            }
        }
    }

    #[test]
    fn review_scopes_later_receipts_to_recorded_failed_dispatches() {
        use serde_json::json;
        let first = PlannerDispatch {
            turn_id: uuid::Uuid::new_v4(), channel: PlannerChannel::User, session_bytes: 0,
        };
        let history = format!("{}\n", json!({"type":"message","id":"goal","parentId":null,
            "message":{"role":"user","piNTurnId":first.turn_id,"content":"plan 中文"}}));
        let failed = PlannerDispatch {
            turn_id: uuid::Uuid::new_v4(), channel: PlannerChannel::User, session_bytes: history.len() as u64,
        };
        let review = |aborted| PlannerOpening { dispatch: Some(first), transfer: None, aborted };
        let startup = json!({"type":"session_info","id":"meta","parentId":"goal"});
        let user = json!({"type":"message","id":"change","parentId":"meta",
            "message":{"role":"user","piNTurnId":failed.turn_id,"content":"revise"}});
        let data = format!("{history}{startup}\n{user}\n");
        let received = |proof: PlannerOpening, body: &str| {
            planner_input_received(&mut body.as_bytes(), &proof, None)
        };
        assert_eq!(received(review(vec![failed]), &data), Ok(true));
        assert_eq!(received(review(vec![failed]), &history), Ok(true), "failed before delivery");
        assert_eq!(received(review(vec![failed]).for_continuation(failed), &data), Ok(true));
        assert!(received(review(vec![failed]).for_continuation(first), &data).is_err());
        for invalid in [
            vec![],
            vec![PlannerDispatch { turn_id: uuid::Uuid::new_v4(), ..failed }],
            vec![PlannerDispatch { channel: PlannerChannel::Rework, ..failed }],
            vec![PlannerDispatch { session_bytes: failed.session_bytes + 1, ..failed }],
        ] {
            assert!(received(review(invalid), &data).is_err());
        }
        let mut duplicate = user.clone();
        duplicate["id"] = json!("duplicate");
        duplicate["parentId"] = json!("change");
        assert!(received(review(vec![failed]), &format!("{data}{duplicate}\n")).is_err());
        let reset = json!({"type":"session_info","id":"reset","parentId":null});
        assert!(received(review(vec![failed]), &format!("{data}{reset}\n")).is_err());
    }

    #[test]
    fn a_receipt_in_startup_metadata_cannot_be_skipped() {
        let mut data = concat!(
            r#"{"type":"message","id":"sys","parentId":null,"message":{"role":"system","piNTurnId":"one"}}"#, "\n",
            r#"{"type":"message","id":"u","parentId":"sys","message":{"role":"user","piNTurnId":"one"}}"#, "\n",
        ).as_bytes();
        assert!(turn_receipt(&mut data, Some(TurnReceipt::Node("one")), 0).is_err());
    }

    #[test]
    fn all_writers_require_the_exact_channel_at_the_same_utf8_boundary() {
        use serde_json::json;
        let id = uuid::Uuid::new_v4();
        let prefix = format!("{}\n", json!({"type":"message","id":"prior","parentId":null,
            "message":{"role":"user","content":"old 中文","piNTurnId":"old"}}));
        let cursor = prefix.len() as u64;
        let attempt = id.to_string();
        let ordinary = json!({"role":"user","piNTurnId":id,"content":"same"});
        let rework = json!({"role":"user","piNTurnId":id,"content":"same",
            "piNPlannerContext":{"kind":"rework","note":"private"}});
        let review = json!({"role":"user","piNTurnId":id,"content":"same",
            "piNPlannerContext":{"kind":"review"}});
        let receipts = [
            TurnReceipt::Node(&attempt), TurnReceipt::Merger(&attempt),
            TurnReceipt::Planner(&attempt, PlannerChannel::User),
            TurnReceipt::Planner(&attempt, PlannerChannel::Rework),
            TurnReceipt::Planner(&attempt, PlannerChannel::Review),
        ];
        for (message, accepted) in [
            (ordinary, [true, true, true, false, false]),
            (rework, [false, false, false, true, false]),
            (review, [false, false, false, false, true]),
        ] {
            let row = json!({"type":"message","id":"claimed","parentId":"prior","message":message});
            let data = format!("{prefix}{row}\n");
            for (proof, valid) in receipts.into_iter().zip(accepted) {
                let result = turn_receipt(&mut data.as_bytes(), Some(proof), cursor);
                assert_eq!(result == Ok(true), valid);
                assert!(turn_receipt(&mut data.as_bytes(), Some(proof), cursor + 1).is_err());
                assert_eq!(turn_receipt(&mut prefix.as_bytes(), Some(proof), cursor), Ok(false));
                let other = json!({"type":"session_info","id":"new","parentId":"prior"});
                assert!(turn_receipt(&mut format!("{data}{other}\n").as_bytes(), Some(proof), cursor).is_err());
            }
        }
    }

    #[test]
    fn inherited_reply_is_not_evidence_of_a_later_planner_dispatch() {
        use serde_json::json;
        let id = uuid::Uuid::new_v4();
        let history = format!("{}\n{}\n",
            json!({"type":"message","id":"user","parentId":null,"message":{"role":"user","content":"same"}}),
            json!({"type":"message","id":"answer","parentId":"user","message":{"role":"assistant"}}));
        let opening = PlannerOpening { aborted: vec![], transfer: Some("answer".into()), dispatch: Some(PlannerDispatch {
            turn_id: id, session_bytes: history.len() as u64, channel: PlannerChannel::User,
        }) };
        let received = |body: &str| planner_input_received(&mut body.as_bytes(), &opening, Some(2));
        assert_eq!(received(&history), Ok(false));
        let mut row = json!({"type":"message","id":"later","parentId":"answer",
            "message":{"role":"user","content":"same","piNTurnId":uuid::Uuid::new_v4()}});
        assert!(received(&format!("{history}{row}\n")).is_err());
        row["message"]["piNTurnId"] = json!(id);
        assert_eq!(received(&format!("{history}{row}\n")), Ok(true));
        row["parentId"] = json!("user");
        assert_eq!(received(&format!("{history}{row}\n")), Ok(false));
    }

    #[test]
    fn a_turn_boundary_is_not_delivery_authority() {
        use serde_json::json;
        let node = TurnReceipt::Node("same");
        let native = TurnReceipt::NativeNode("same");
        let feedback = TurnReceipt::Feedback("same");
        for (tags, allowed) in [
            (json!({}), [false, false, false]),
            (json!({"piNTurnId":"same"}), [true, true, false]),
            (json!({"piNFeedbackId":"same"}), [false, false, true]),
            (json!({"piNTurnId":"other"}), [false, false, false]),
            (json!({"piNTurnId":"same","piNFeedbackId":"same"}), [false, false, false]),
            (json!({"piNTurnId":"same","piNPlannerSteerId":"same"}), [false, false, false]),
        ] {
            let mut message = tags;
            message["role"] = json!("user");
            message["content"] = json!("typed");
            let row = json!({"type":"message","id":"u","parentId":null,"message":message});
            let raw = format!("{row}\n");
            for (expected, ok) in [node, native, feedback].into_iter().zip(allowed) {
                let result = turn_receipt(&mut raw.as_bytes(), Some(expected), 0);
                if ok { assert_eq!(result, Ok(true)); } else { assert!(result.is_err()); }
            }
        }
    }
}
