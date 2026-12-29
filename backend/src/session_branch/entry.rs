//! One streaming reader for Pi session entries. Projections choose how much
//! payload to keep, not what constitutes a conversation input. In particular,
//! a custom_message is an input only with a receipt on the entry itself.
use crate::session_metadata::PlannerContext;
use serde::de::{self, DeserializeSeed};
use std::{borrow::Cow, io::BufRead};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Projection {
    /// Writer pins and delivery proofs never need prompt or attachment bodies.
    Metadata,
    /// Edits additionally compare user text.
    Selection,
    /// Retain reply and tool metadata. Validate only the selected prefix.
    Fork,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Input {
    None,
    User,
    Rework,
    Feedback,
    Native,
    Review,
}

impl Input {
    pub fn user_message(self) -> bool {
        matches!(self, Self::User | Self::Rework | Self::Feedback)
    }

    // Planner reviews are stored as Pi users, but do not start an editable
    // conversation turn. Retention checks must still account for their rows.
    pub fn persisted_user(self) -> bool {
        self.user_message() || self == Self::Review
    }

    pub fn starts_turn(self) -> bool {
        self.user_message() || self == Self::Native
    }
}

#[derive(Default)]
struct Fields<'a> {
    id: Option<Cow<'a, str>>,
    parent: Option<Option<Cow<'a, str>>>,
    kind: Option<Cow<'a, str>>,
    timestamp: Option<Cow<'a, str>>,
    message: Option<Message<'a>>,
    custom_type: Option<Cow<'a, str>>,
    custom_turn: Option<Cow<'a, str>>,
    display: Option<bool>,
    payload: bool,
}

#[derive(Default)]
pub(super) struct Message<'a> {
    pub role: Option<Cow<'a, str>>,
    pub parts: Option<Vec<Cow<'a, str>>>,
    pub timestamp: Option<u64>,
    pub request: Option<Cow<'a, str>>,
    pub invalid_receipt: bool,
    pub goal: Option<bool>,
    pub tool_call_id: Option<Cow<'a, str>>,
    pub is_error: Option<bool>,
    stop_reason: Option<Cow<'a, str>>,
    planner_context: Option<Result<bool, &'static str>>,
    feedback: Option<Cow<'a, str>>,
    turn: Option<Cow<'a, str>>,
}

pub(crate) struct Row<'a> {
    pub(super) id: Cow<'a, str>,
    pub(super) parent: Option<Option<Cow<'a, str>>>,
    pub(super) kind: Cow<'a, str>,
    pub(super) timestamp: Option<Cow<'a, str>>,
    pub(super) custom_type: Option<Cow<'a, str>>,
    pub(super) message: Option<Message<'a>>,
    pub(super) input: Input,
    pub(super) issue: Option<&'static str>,
    custom_turn: Option<Cow<'a, str>>,
}

impl<'a> Row<'a> {
    pub(super) fn parse(line: &'a str, mode: Projection) -> Result<Self, String> {
        let mut fields = Fields::default();
        let mut json = serde_json::Deserializer::from_str(line);
        Pick::Row(&mut fields, mode)
            .deserialize(&mut json)
            .and_then(|_| json.end())
            .map_err(|_| "Invalid Pi session entry")?;
        let kind = fields.kind.filter(|k| !matches!(k.as_ref(), "" | "session"))
            .ok_or("Invalid Pi session entry")?;
        let id = fields.id.filter(|s| !s.is_empty()).ok_or("Pi session entry has no identity")?;
        let message = fields.message.as_ref();
        let valid_custom = fields.custom_type.as_deref().is_some_and(|s| !s.is_empty())
            && fields.display.is_some() && fields.payload;
        let mut issue = None;
        let input = if let Some(turn) = &fields.custom_turn {
            if kind != "custom_message" || message.is_some() || turn.is_empty() {
                issue = Some("Misplaced Pi custom turn receipt");
            } else if !valid_custom {
                issue = Some("Invalid Pi custom message");
            }
            Input::Native
        } else if kind == "message" {
            let msg = message.ok_or("Missing Pi message")?;
            if let Some(Err(error)) = msg.planner_context { issue = Some(error); }
            match msg.role.as_deref() {
                None | Some("") => return Err("Invalid Pi session entry".into()),
                Some("user") if msg.planner_context == Some(Ok(true)) => Input::Review,
                Some("user") if msg.planner_context == Some(Ok(false)) => Input::Rework,
                Some("user") if msg.feedback.is_some() => Input::Feedback,
                Some("user") => Input::User,
                _ => Input::None,
            }
        } else {
            Input::None
        };
        if mode != Projection::Fork {
            if let Some(error) = issue { return Err(error.into()); }
        }
        Ok(Self {
            kind, id, parent: fields.parent, timestamp: fields.timestamp, message: fields.message,
            custom_type: fields.custom_type, custom_turn: fields.custom_turn, input, issue,
        })
    }

    pub(super) fn role(&self) -> Option<&str> {
        if self.kind != "message" { return None; }
        self.message.as_ref()?.role.as_deref()
    }

    pub(super) fn startup_metadata(&self) -> bool {
        !self.input.starts_turn() && super::is_startup_metadata(&self.kind, self.custom_type.as_deref(), self.role())
    }

    pub(super) fn completed_reply(&self) -> bool {
        self.role() == Some("assistant") && !matches!(
            self.message.as_ref().and_then(|m| m.stop_reason.as_deref()),
            Some("toolUse" | "aborted" | "error")
        )
    }

    /// A user row can be editable without bearing a dispatch receipt.
    /// Conversely a tag in the wrong place is a conflict, not a missing tag.
    pub(super) fn receipt_id(&self) -> Result<Option<&str>, String> {
        if let Some(id) = self.custom_turn.as_deref() { return Ok(Some(id)); }
        let Some(message) = &self.message else { return Ok(None) };
        let Some(id) = message.turn.as_deref().or(message.feedback.as_deref()) else { return Ok(None) };
        if !self.input.persisted_user() || message.invalid_receipt || message.request.is_some()
            || (message.feedback.is_some() && message.planner_context.is_some()) || id.is_empty()
        {
            return Err("Invalid Pi user receipt".into());
        }
        Ok(Some(id))
    }
}

pub(crate) fn read_session_entry<'a>(
    reader: &mut impl BufRead,
    line: &'a mut String,
) -> Result<Option<(Row<'a>, usize)>, String> {
    line.clear();
    let bytes = reader.read_line(line).map_err(|e| e.to_string())?;
    if bytes == 0 {
        return Ok(None);
    }
    if !line.ends_with('\n') {
        return Err("Incomplete Pi session entry".into());
    }
    Ok(Some((Row::parse(line, Projection::Metadata)?, bytes)))
}

// Keep Cow directly on a borrowed field. Option<Cow<str>> alone would
// allocate even for unescaped parent and tool IDs.
#[derive(serde::Deserialize)]
struct Text<'a>(#[serde(borrow)] Cow<'a, str>);

// serde_json's IgnoredAny skips range, surrogate and nesting checks. Walk
// discarded values with deserialize_any instead, without building a DOM.
// A message's content may precede its role; borrow text until both are known.
enum Pick<'a, 'de> {
    Row(&'a mut Fields<'de>, Projection),
    Message(&'a mut Message<'de>, Projection),
    Content(&'a mut Option<Vec<Cow<'de, str>>>),
    Block(&'a mut Vec<Cow<'de, str>>),
    Text(&'a mut Option<Cow<'de, str>>),
    Time(&'a mut Option<u64>),
    Bool(&'a mut Option<bool>),
    Payload(&'a mut bool),
    Skip,
}

impl<'de> DeserializeSeed<'de> for Pick<'_, 'de> {
    type Value = ();

    fn deserialize<D: de::Deserializer<'de>>(mut self, d: D) -> Result<(), D::Error> {
        // Like a JSON object, a later value replaces rather than merges
        // the earlier one, including when the new value is not a string.
        match &mut self {
            Self::Text(value) => **value = None,
            Self::Time(value) => **value = None,
            Self::Bool(value) => **value = None,
            Self::Payload(value) => **value = false,
            Self::Content(value) => **value = None,
            _ => {}
        }
        d.deserialize_any(self)
    }
}

impl<'de> de::Visitor<'de> for Pick<'_, 'de> {
    type Value = ();

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a Pi session entry")
    }

    fn visit_map<M: de::MapAccess<'de>>(mut self, mut map: M) -> Result<(), M::Error> {
        let (mut kind, mut text) = (None, None);
        // An explicit null must not let a second field override a checkpoint
        // identity, completion reason or tool verdict.
        let (mut time_seen, mut stop_seen, mut call_seen, mut verdict_seen) = (false, false, false, false);
        while let Some(Text(key)) = map.next_key()? {
            match (&mut self, key.as_ref()) {
                (Self::Row(row, _), "type") if row.kind.is_none() => {
                    row.kind = Some(map.next_value::<Text>()?.0);
                }
                (Self::Row(row, _), "id") if row.id.is_none() => {
                    row.id = Some(map.next_value::<Text>()?.0);
                }
                (Self::Row(row, _), "parentId") if row.parent.is_none() => {
                    row.parent = Some(map.next_value::<Option<Text>>()?.map(|id| id.0));
                }
                (Self::Row(..), "type" | "id" | "parentId") => {
                    return Err(de::Error::custom("Ambiguous Pi session entry"));
                }
                (Self::Row(row, _), "timestamp") => map.next_value_seed(Pick::Text(&mut row.timestamp))?,
                (Self::Row(row, _), "customType") => {
                    if row.custom_type.is_some() { return Err(de::Error::duplicate_field("customType")); }
                    row.custom_type = Some(map.next_value::<Text>()?.0);
                }
                (Self::Row(row, _), "display") => map.next_value_seed(Pick::Bool(&mut row.display))?,
                (Self::Row(row, _), "content") => map.next_value_seed(Pick::Payload(&mut row.payload))?,
                (Self::Row(row, _), crate::session_metadata::CUSTOM_TURN_ID) => {
                    if row.custom_turn.is_some() {
                        return Err(de::Error::duplicate_field(crate::session_metadata::CUSTOM_TURN_ID));
                    }
                    row.custom_turn = Some(map.next_value::<Text>()?.0);
                }
                (Self::Row(row, mode), "message") => {
                    if row.message.is_some() { return Err(de::Error::duplicate_field("message")); }
                    map.next_value_seed(Pick::Message(row.message.insert(Message::default()), *mode))?;
                }
                (Self::Message(msg, _), "role") => {
                    if msg.role.is_some() {
                        return Err(de::Error::duplicate_field("role"));
                    }
                    map.next_value_seed(Pick::Text(&mut msg.role))?;
                }
                (Self::Message(msg, Projection::Selection), "content") if msg.role.as_deref().is_none_or(|r| r == "user") => {
                    map.next_value_seed(Pick::Content(&mut msg.parts))?;
                }
                (Self::Message(msg, _), "piNGoal") => map.next_value_seed(Pick::Bool(&mut msg.goal))?,
                (Self::Message(msg, _), "stopReason") => {
                    if std::mem::replace(&mut stop_seen, true) { return Err(de::Error::duplicate_field("stopReason")); }
                    msg.stop_reason = map.next_value::<Option<Text>>()?.map(|s| s.0);
                }
                (Self::Message(msg, Projection::Fork), "toolCallId") => {
                    if std::mem::replace(&mut call_seen, true) { return Err(de::Error::duplicate_field("toolCallId")); }
                    msg.tool_call_id = map.next_value::<Option<Text>>()?.map(|s| s.0);
                }
                (Self::Message(msg, Projection::Fork), "isError") => {
                    if std::mem::replace(&mut verdict_seen, true) { return Err(de::Error::duplicate_field("isError")); }
                    map.next_value_seed(Pick::Bool(&mut msg.is_error))?;
                }
                (Self::Message(msg, mode), crate::session_metadata::PLANNER_CONTEXT) => {
                    if msg.planner_context.is_some() {
                        return Err(de::Error::duplicate_field(crate::session_metadata::PLANNER_CONTEXT));
                    }
                    msg.planner_context = Some(if *mode == Projection::Fork {
                        PlannerContext::decode(&map.next_value()?).map(|context| context.is_review())
                    } else {
                        let context: PlannerContext = map.next_value()?;
                        context.validate().map_err(de::Error::custom)?;
                        Ok(context.is_review())
                    });
                }
                (Self::Message(msg, mode), "timestamp") => {
                    if std::mem::replace(&mut time_seen, true) { return Err(de::Error::duplicate_field("timestamp")); }
                    if *mode == Projection::Fork {
                        msg.timestamp = map.next_value()?;
                    } else {
                        map.next_value_seed(Pick::Time(&mut msg.timestamp))?;
                        msg.invalid_receipt |= msg.timestamp.is_none();
                    }
                }
                (Self::Message(msg, _), crate::session_metadata::TURN_ID) => {
                    if msg.turn.is_some() { return Err(de::Error::duplicate_field("piNTurnId")); }
                    msg.turn = Some(map.next_value::<Text>()?.0);
                    msg.invalid_receipt |= msg.request.is_some() || msg.feedback.is_some();
                }
                (Self::Message(msg, _), crate::session_metadata::FEEDBACK_ID) => {
                    if msg.feedback.is_some() { return Err(de::Error::duplicate_field("piNFeedbackId")); }
                    msg.feedback = Some(map.next_value::<Text>()?.0);
                    msg.invalid_receipt |= msg.request.is_some() || msg.turn.is_some();
                }
                (Self::Message(msg, _), crate::session_metadata::PLANNER_ID) => {
                    msg.invalid_receipt |= msg.request.is_some() || msg.feedback.is_some() || msg.turn.is_some();
                    map.next_value_seed(Pick::Text(&mut msg.request))?;
                    msg.invalid_receipt |= msg.request.is_none();
                }
                (Self::Block(_), "type") => map.next_value_seed(Pick::Text(&mut kind))?,
                (Self::Block(_), "text") => map.next_value_seed(Pick::Text(&mut text))?,
                _ => map.next_value_seed(Pick::Skip)?,
            }
        }
        if let (Self::Block(parts), Some("text"), Some(text)) = (self, kind.as_deref(), text) {
            parts.push(text);
        }
        Ok(())
    }

    fn visit_seq<S: de::SeqAccess<'de>>(self, mut seq: S) -> Result<(), S::Error> {
        if let Self::Payload(present) = self {
            *present = true;
            while seq.next_element_seed(Pick::Skip)?.is_some() {}
        } else if let Self::Content(content) = self {
            let parts = content.insert(Vec::new());
            while seq.next_element_seed(Pick::Block(parts))?.is_some() {}
        } else {
            while seq.next_element_seed(Pick::Skip)?.is_some() {}
        }
        Ok(())
    }

    fn visit_borrowed_str<E>(self, s: &'de str) -> Result<(), E> {
        self.string(Cow::Borrowed(s));
        Ok(())
    }

    fn visit_str<E>(self, s: &str) -> Result<(), E> {
        if let Self::Payload(present) = self {
            *present = true;
        } else if matches!(self, Self::Text(_) | Self::Content(_)) {
            self.string(Cow::Owned(s.into()));
        }
        Ok(())
    }

    fn visit_u64<E>(self, n: u64) -> Result<(), E> {
        if let Self::Time(time) = self {
            *time = Some(n);
        }
        Ok(())
    }

    fn visit_bool<E>(self, value: bool) -> Result<(), E> {
        if let Self::Bool(target) = self {
            *target = Some(value);
        }
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<(), E> { Ok(()) }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> { Ok(()) }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> { Ok(()) }
}

impl<'de> Pick<'_, 'de> {
    fn string(self, s: Cow<'de, str>) {
        match self {
            Self::Payload(present) => *present = true,
            Self::Text(target) => *target = Some(s),
            Self::Content(parts) => *parts = Some(vec![s]),
            _ => {}
        }
    }
}
