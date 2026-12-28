//! One file-order Pi topology for conversation forks and verified edits.
//! Only selection projects user text; commit parses just the drained suffix.
use super::*;
use serde::de::{self, DeserializeSeed};
use sha1_checked::{Digest, Sha1};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    io::{BufRead, BufReader, Read},
    sync::Arc,
};

mod planner_retry;
pub(crate) use planner_retry::PlannerEditDelivery;

const CHANGED: &str = "Pi session history changed after validation";
const MISSING_TIMESTAMP: &str = "2025-01-01T00:00:00.000Z";

fn digest(hash: Sha1) -> Result<[u8; 20], String> {
    let result = hash.try_finalize();
    if result.has_collision() {
        return Err("Invalid Pi session history digest".into());
    }
    Ok((*result.hash()).into())
}

#[derive(PartialEq, Eq)]
pub(super) struct History {
    count: usize,
    bytes: u64,
    digest: [u8; 20],
}

/// Pin header and raw JSONL body separately: fork_session rewrites the
/// former and copies the latter verbatim (including abandoned entries).
pub(super) struct SessionPin {
    pub file: SessionFile,
    pub history: History,
}

#[derive(PartialEq, Eq)]
pub(super) struct SessionFile {
    pub path: PathBuf,
    id: String,
    cwd: PathBuf,
    identity: u128,
    header_hash: [u8; 20],
    header_len: u64,
    pub run: Option<String>,
    pub parent: Option<String>,
    pub inherited_count: Option<u64>,
}

/// Conversation exports can borrow IDs from their input. Streaming edits
/// share each decoded ID between the forward lookup and file-order links.
#[derive(Default)]
pub(super) struct Topology<Id> {
    positions: HashMap<Id, usize>,
    pub entries: Vec<Entry<Id>>,
}

pub(super) struct Entry<Id> {
    pub id: Id,
    pub parent: Option<usize>,
    pub active: bool,
}

impl<Id: std::borrow::Borrow<str> + Clone + Eq + std::hash::Hash> Topology<Id> {
    pub fn push(&mut self, kind: &str, id: Id, parent: Option<&str>) -> Result<(), String> {
        if kind.is_empty() || kind == "session" || id.borrow().is_empty() {
            return Err("Invalid Pi session entry".into());
        }
        // Only explicit null starts a path. Resolve before inserting to
        // exclude self-links, cycles and links outside a copied prefix.
        let parent = parent
            .map(|id| self.positions.get(id).copied().ok_or("Pi session contains a missing parent"))
            .transpose()?;
        if self.positions.insert(id.clone(), self.entries.len()).is_some() {
            return Err("Pi session contains duplicate entry identities".into());
        }
        self.entries.push(Entry { id, parent, active: false });
        Ok(())
    }

    pub fn mark_active(&mut self) {
        // Appended progress may have switched branches since selection.
        for entry in &mut self.entries {
            entry.active = false;
        }
        let mut cursor = self.entries.len().checked_sub(1);
        while let Some(index) = cursor {
            self.entries[index].active = true;
            cursor = self.entries[index].parent;
        }
    }
}

#[derive(Default)]
pub(super) struct WriterIndex {
    pub topology: Topology<Arc<str>>,
    pub leaf_timestamp: String,
}

pub(super) struct User {
    pub timestamp: Option<u64>,
    pub goal: bool,
    pub has_content: bool,
    pub matched: bool,
    pub planner: Option<PlannerUser>,
}

pub(super) struct EditTree {
    pub pin: SessionPin,
    pub prefix: Option<History>,
    pub index: WriterIndex,
    pub users: BTreeMap<usize, User>,
    // Native inputs are ancestors of editable users, never edit candidates.
    pub custom_turns: HashSet<usize>,
    body: Sha1,
    pub handle: fs::File,
    pub len: u64,
}

pub(super) enum ReadFor<'a> {
    Selection(&'a str, bool),
    Followup(&'a [ExecutionUser], &'a [u8; 20]),
    /// The dispatch cursor proved the prompt unread. Keep the exact
    /// failure-time leaf, including any prior edits or inherited history.
    PendingInput(&'a [u8; 20]),
    Fork,
    Retry(&'a crate::model::NodeSessionCut),
    Commit(&'a SessionPin, WriterIndex),
}

#[derive(Default)]
pub(crate) struct Row<'a> {
    id: Option<Cow<'a, str>>,
    parent: Option<Option<Cow<'a, str>>>,
    kind: Option<Cow<'a, str>>,
    timestamp: Option<Cow<'a, str>>,
    message: Option<Message<'a>>,
    custom_turn: Option<Cow<'a, str>>,
}

impl<'a> Row<'a> {
    pub(super) fn parse(line: &'a str, messages: bool) -> Result<Self, String> {
        let mut row = Self::default();
        let mut json = serde_json::Deserializer::from_str(line);
        Pick::Row(&mut row, messages)
            .deserialize(&mut json)
            .and_then(|_| json.end())
            .map_err(|_| "Invalid Pi session entry")?;
        if row.custom_turn.is_some() {
            if row.kind.as_deref() != Some("custom_message") || row.message.is_some() {
                return Err("Misplaced Pi custom turn receipt".into());
            }
            validate_custom_message(line)?;
        }
        Ok(row)
    }

    pub(super) fn is_custom_turn(&self) -> bool {
        self.custom_turn.is_some()
    }

    pub fn role(&self) -> Option<&str> {
        if self.kind.as_deref() != Some("message") {
            return None;
        }
        self.message.as_ref()?.role.as_deref()
    }

    fn verify_turn(&self, expected: TurnReceipt<'_>) -> Result<(), String> {
        if let Some(id) = self.custom_turn.as_deref() {
            if expected != TurnReceipt::NativeNode(id) {
                return Err("Pi custom receipt does not match the bound turn".into());
            }
            return Ok(());
        }
        let expected = match expected {
            TurnReceipt::NativeNode(id) => TurnReceipt::Node(id),
            other => other,
        };
        let message = self.message.as_ref().ok_or(CHANGED)?;
        let receipt = match (message.turn.as_deref(), message.feedback.as_deref()) {
            (Some(id), None) => Some(TurnReceipt::Node(id)),
            (None, Some(id)) => Some(TurnReceipt::Feedback(id)),
            _ => None,
        };
        if self.role() != Some("user") || self.id.as_deref().is_none_or(str::is_empty)
            || message.invalid_receipt || message.request.is_some() || message.planner_context.is_some()
            || receipt != Some(expected)
        {
            return Err("Pi user receipt does not match the bound turn".into());
        }
        Ok(())
    }
}

/// Both channels use the same proof after positioning the writer at its
/// dispatch boundary. The first opening must be unique and an ancestor of
/// the current tip. A later steer is not another opening.
pub(crate) fn turn_receipt(
    reader: &mut impl BufRead,
    expected: Option<TurnReceipt<'_>>,
) -> Result<bool, String> {
    let mut line = String::new();
    let mut suffix = Topology::<Arc<str>>::default();
    while let Some(row) = read_session_entry(reader, &mut line)? {
        let first = suffix.entries.is_empty();
        if first {
            if row.role() != Some("user") && row.custom_turn.is_none() {
                let entry = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                if startup_metadata(&entry) { continue; }
                return Err("Unexpected Pi activity after the input boundary".into());
            }
            let Some(expected) = expected else { return Ok(true) };
            row.verify_turn(expected)?;
        } else if row.custom_turn.is_some()
            || row.message.as_ref().is_some_and(|m| m.turn.is_some() || m.feedback.is_some())
        {
            return Err("Multiple Pi opening receipts after the input boundary".into());
        }
        // The receipt's parent can predate the cursor. A later branch to
        // that prefix cannot prove delivery on the active conversation.
        let parent = row.parent.ok_or("Missing Pi session parent")?;
        suffix.push(
            row.kind.as_deref().ok_or(CHANGED)?,
            Arc::from(row.id.as_deref().ok_or(CHANGED)?),
            if first { None } else { parent.as_deref() },
        )?;
    }
    if suffix.entries.is_empty() { return Ok(false); }
    suffix.mark_active();
    if !suffix.entries[0].active {
        return Err("The Pi turn receipt is no longer on the active branch".into());
    }
    Ok(true)
}

fn validate_custom_message(line: &str) -> Result<(), String> {
    let message: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    if message["customType"].as_str().is_none_or(str::is_empty)
        || !message["display"].is_boolean()
        || !(message["content"].is_string() || message["content"].is_array())
    {
        return Err("Invalid Pi custom message".into());
    }
    Ok(())
}

/// A triggered Pi custom message has no user row. Unlike ordinary extension
/// metadata it can establish a conversation, but only with a prepared
/// admission and an assistant response on the same active branch.
pub(crate) fn planner_input_received(reader: &mut impl BufRead, prepared: bool) -> Result<bool, String> {
    let mut line = String::new();
    let mut user = false;
    let mut tree = Topology::<Arc<str>>::default();
    #[derive(Clone, Copy)]
    enum Evidence { Empty, Custom, Confirmed }
    let mut inputs = Vec::new();
    while let Some(row) = read_session_entry(reader, &mut line)? {
        user |= row.role() == Some("user");
        if !prepared { continue; }
        let kind = row.kind.as_deref().ok_or(CHANGED)?;
        tree.push(kind, Arc::from(row.id.as_deref().ok_or(CHANGED)?),
            row.parent.as_ref().ok_or("Missing Pi session parent")?.as_deref())?;
        let prior = tree.entries.last().and_then(|entry| entry.parent)
            .map_or(Evidence::Empty, |parent| inputs[parent]);
        let evidence = match (prior, row.role(), kind) {
            (_, Some("user"), _) | (Evidence::Custom, Some("assistant"), _) => Evidence::Confirmed,
            (Evidence::Empty, _, "custom_message") => {
                validate_custom_message(&line)?;
                Evidence::Custom
            }
            _ => prior,
        };
        inputs.push(evidence);
    }
    if !prepared { return Ok(user); }
    Ok(matches!(inputs.last(), Some(Evidence::Confirmed)))
}

/// Feedback and Planner recovery need complete records, not a DOM of every
/// tool result and image. Only tree readers require a full parent chain.
pub(crate) fn read_session_entry<'a>(
    reader: &mut impl BufRead,
    line: &'a mut String,
) -> Result<Option<Row<'a>>, String> {
    line.clear();
    if reader.read_line(line).map_err(|e| e.to_string())? == 0 {
        return Ok(None);
    }
    if !line.ends_with('\n') {
        return Err("Incomplete Pi session entry".into());
    }
    let row = Row::parse(line, true)?;
    if matches!(row.kind.as_deref(), None | Some("" | "session"))
        || row.id.as_deref().is_none_or(str::is_empty)
        || (row.kind.as_deref() == Some("message") && row.role().is_none_or(str::is_empty))
    {
        return Err("Invalid Pi session entry".into());
    }
    Ok(Some(row))
}

#[derive(Default)]
struct Message<'a> {
    role: Option<Cow<'a, str>>,
    parts: Option<Vec<Cow<'a, str>>>,
    timestamp: Option<u64>,
    request: Option<Cow<'a, str>>,
    feedback: Option<Cow<'a, str>>,
    turn: Option<Cow<'a, str>>,
    invalid_receipt: bool,
    planner_context: Option<crate::session_metadata::PlannerContext>,
    goal: bool,
}

impl Message<'_> {
    // This is a retention proof, not a text search. Every persisted user
    // must agree with an earlier delivery in order, including its identity.
    fn verify_delivery(
        self,
        id: &str,
        delivered: &mut std::slice::Iter<'_, ExecutionUser>,
    ) -> Result<(), String> {
        match self.role.as_deref() {
            Some("user") => {}
            None | Some("") => return Err(CHANGED.into()),
            _ => return Ok(()),
        }
        let expected = delivered.next().ok_or(CHANGED)?;
        let user = self.project(expected.session_text(), false);
        if !user.matched
            || (expected.entry_id.is_none() && expected.timestamp.is_none())
            || expected.entry_id.as_deref().is_some_and(|key| key != id)
            || expected.timestamp.is_some_and(|t| user.timestamp != Some(t))
        {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    fn project(self, text: &str, is_planner: bool) -> User {
        let has_content = self.parts.is_some();
        let mut planner = None;
        let matched = self.parts.is_some_and(|parts| {
            if is_planner {
                if self.invalid_receipt {
                    return false;
                }
                let user = planner_parts(
                    self.timestamp,
                    self.request.as_deref(),
                    parts.iter().map(AsRef::as_ref).collect(),
                );
                let matched = matches_user_text(&user.text, text, true);
                planner = Some(user);
                matched
            } else {
                let body = parts.join("");
                matches_user_text(&body, text, false)
            }
        });
        User {
            timestamp: self.timestamp,
            goal: self.goal,
            has_content,
            matched,
            planner,
        }
    }
}

// Keep Cow directly on a borrowed field. Option<Cow<str>> alone would
// allocate even for unescaped parent and tool IDs.
#[derive(serde::Deserialize)]
pub(super) struct Text<'a>(#[serde(borrow)] Cow<'a, str>);

impl std::ops::Deref for Text<'_> {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

// serde_json's IgnoredAny skips range, surrogate and nesting checks. Walk
// discarded values with deserialize_any instead, without building a DOM.
// A message's content may precede its role; borrow text until both are known.
enum Pick<'a, 'de> {
    Row(&'a mut Row<'de>, bool),
    Message(&'a mut Message<'de>),
    Content(&'a mut Option<Vec<Cow<'de, str>>>),
    Block(&'a mut Vec<Cow<'de, str>>),
    Text(&'a mut Option<Cow<'de, str>>),
    Time(&'a mut Option<u64>),
    Goal(&'a mut bool),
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
            Self::Goal(value) => **value = false,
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
                (Self::Row(row, true), crate::session_metadata::CUSTOM_TURN_ID) => {
                    if row.custom_turn.is_some() {
                        return Err(de::Error::duplicate_field(crate::session_metadata::CUSTOM_TURN_ID));
                    }
                    row.custom_turn = Some(map.next_value::<Text>()?.0);
                }
                (Self::Row(row, true), "message") => {
                    if row.message.is_some() { return Err(de::Error::duplicate_field("message")); }
                    map.next_value_seed(Pick::Message(row.message.insert(Message::default())))?;
                }
                (Self::Message(msg), "role") => {
                    if msg.role.is_some() {
                        return Err(de::Error::duplicate_field("role"));
                    }
                    map.next_value_seed(Pick::Text(&mut msg.role))?;
                }
                (Self::Message(msg), "content") if msg.role.as_deref().is_none_or(|r| r == "user") => {
                    map.next_value_seed(Pick::Content(&mut msg.parts))?;
                }
                (Self::Message(msg), "piNGoal") => map.next_value_seed(Pick::Goal(&mut msg.goal))?,
                (Self::Message(msg), crate::session_metadata::PLANNER_CONTEXT) => {
                    if msg.planner_context.is_some() {
                        return Err(de::Error::duplicate_field(crate::session_metadata::PLANNER_CONTEXT));
                    }
                    let context: crate::session_metadata::PlannerContext = map.next_value()?;
                    context.validate().map_err(de::Error::custom)?;
                    msg.planner_context = Some(context);
                }
                (Self::Message(msg), "timestamp") => {
                    map.next_value_seed(Pick::Time(&mut msg.timestamp))?;
                    msg.invalid_receipt |= msg.timestamp.is_none();
                }
                (Self::Message(msg), crate::session_metadata::TURN_ID) => {
                    if msg.turn.is_some() { return Err(de::Error::duplicate_field("piNTurnId")); }
                    msg.turn = Some(map.next_value::<Text>()?.0);
                    msg.invalid_receipt |= msg.request.is_some() || msg.feedback.is_some();
                }
                (Self::Message(msg), crate::session_metadata::FEEDBACK_ID) => {
                    if msg.feedback.is_some() { return Err(de::Error::duplicate_field("piNFeedbackId")); }
                    msg.feedback = Some(map.next_value::<Text>()?.0);
                    msg.invalid_receipt |= msg.request.is_some() || msg.turn.is_some();
                }
                (Self::Message(msg), crate::session_metadata::PLANNER_ID) => {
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
        if let Self::Content(content) = self {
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
        if matches!(self, Self::Text(_) | Self::Content(_)) {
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
        if let Self::Goal(goal) = self {
            *goal = value;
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
            Self::Text(target) => *target = Some(s),
            Self::Content(parts) => *parts = Some(vec![s]),
            _ => {}
        }
    }
}

fn writer_digest(body: Sha1, header: [u8; 20], identity: u128) -> Result<[u8; 20], String> {
    digest(body.chain_update(header).chain_update(identity.to_le_bytes()))
}

pub(crate) fn ensure_planner_marker(root: &Path, state: &crate::model::Snapshot) -> Result<(), String> {
    let Some(pending) = state.pending_planner_edit() else { return Ok(()) };
    let Some(cut) = &pending.input.session_cut else { return Ok(()) };
    let directory = files::planner_directory(root, &state.run_id)?;
    ensure_marker(&directory, &state.run_id, cut)
}

/// SQLite is authoritative for saved edits. Complete an interrupted marker
/// only on the same private file with the exact sealed prefix and an empty,
/// partial or complete copy of this suffix. Never truncate other progress.
pub(super) fn ensure_marker(
    directory: &Path,
    id: &str,
    cut: &crate::model::NodeSessionCut,
) -> Result<(), String> {
    let marker = &cut.marker;
    let (_, handle, identity) = files::locate(directory, id, true)?.ok_or(CHANGED)?;
    let mut input = BufReader::new(handle);
    let (_, header) = read_header_line(&mut input, directory, id)?;
    let original = cut.writer_bytes.checked_sub(marker.len() as u64).ok_or(CHANGED)?;
    let body_len = original.checked_sub(header.len() as u64).ok_or(CHANGED)?;
    let mut body = (&mut input).take(body_len);
    let hash = body_hash(&mut body, Sha1::new())?.chain_update(marker.as_bytes());
    let header_hash = digest(Sha1::new().chain_update(header.as_bytes()))?;
    if body.limit() != 0 || writer_digest(hash, header_hash, identity)? != cut.writer_seal {
        return Err(CHANGED.into());
    }
    let mut tail = Vec::new();
    (&mut input).take(marker.len() as u64 + 1).read_to_end(&mut tail).map_err(|e| e.to_string())?;
    let mut handle = input.into_inner();
    if !marker.as_bytes().starts_with(&tail)
        || handle.metadata().map_err(|e| e.to_string())?.len() != original + tail.len() as u64
    {
        return Err(CHANGED.into());
    }
    if tail.len() < marker.len() {
        handle.write_all(&marker.as_bytes()[tail.len()..]).map_err(|e| e.to_string())?;
    }
    handle.sync_data().map_err(|e| e.to_string())
}

impl SessionFile {
    // Pin the managed file and exact header/body, not just the UUID in a
    // writable JSON header. No paths or message contents enter Run events.
    pub(super) fn seal(&self, body: Sha1) -> Result<[u8; 20], String> {
        writer_digest(body, self.header_hash, self.identity)
    }

    pub(super) fn verify(&self, body: Sha1, expected: &[u8; 20]) -> Result<(), String> {
        if self.seal(body)? != *expected {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    fn directory(&self) -> Result<&Path, String> {
        self.path
            .parent()
            .ok_or_else(|| "Missing session directory".into())
    }

    pub(super) fn open(
        directory: &Path,
        id: &str,
        cwd: &Path,
        commit: bool,
    ) -> Result<(Self, BufReader<fs::File>, Value), String> {
        let (path, file, identity) =
            files::locate(directory, id, commit)?.ok_or("Missing Pi session file")?;
        let mut input = BufReader::new(file);
        let (header, line) = read_session_header(&mut input, directory, id)?;
        validate_session_cwd(&header, cwd)?;
        let source = Self {
            path,
            identity,
            id: id.into(),
            cwd: cwd.into(),
            header_len: line.len() as u64,
            header_hash: digest(Sha1::new().chain_update(line.as_bytes()))?,
            run: header["piNRunId"].as_str().map(str::to_owned),
            parent: header["parentSession"].as_str().map(str::to_owned),
            inherited_count: header["piNInheritedEntries"].as_u64(),
        };
        Ok((source, input, header))
    }
}

impl EditTree {
    pub fn read(directory: &Path, id: &str, cwd: &Path, purpose: ReadFor<'_>) -> Result<Self, String> {
        let (file, input, header) =
            SessionFile::open(directory, id, cwd, matches!(purpose, ReadFor::Commit(..)))?;
        let mut tree = Self::read_open(file, input, purpose)?;
        if tree.index.topology.entries.is_empty() {
            // A rejected opening can leave a header but no leaf.
            tree.index.leaf_timestamp = header["timestamp"].as_str().unwrap_or(MISSING_TIMESTAMP).into();
        }
        Ok(tree)
    }

    fn read_open(
        file: SessionFile,
        mut input: BufReader<fs::File>,
        purpose: ReadFor<'_>,
    ) -> Result<Self, String> {
        let mut len = file.header_len;
        let mut hash = Sha1::new();
        let mut index = WriterIndex::default();
        let mut selection = None;
        let mut followup = None;
        let mut pending = None;
        let mut allow_empty = false;
        let mut boundary = None;
        let mut retry = None;
        match purpose {
            ReadFor::Selection(text, planner) => selection = Some((text, planner)),
            ReadFor::Followup(delivered, seal) => {
                if delivered.is_empty() || file.parent.is_some() || file.inherited_count.is_some() {
                    return Err(CHANGED.into());
                }
                followup = Some((delivered.iter(), seal));
            }
            ReadFor::PendingInput(seal) => {
                pending = Some(seal);
                allow_empty = true;
            }
            ReadFor::Fork => boundary = file.inherited_count,
            ReadFor::Retry(cut) => retry = Some(cut),
            ReadFor::Commit(pin, pinned) => {
                // The writer can progress while draining. Reuse links only
                // after proving every byte of the indexed prefix on this handle.
                if file != pin.file || pinned.topology.entries.len() != pin.history.count {
                    return Err(CHANGED.into());
                }
                let mut prefix = (&mut input).take(pin.history.bytes);
                hash = body_hash(&mut prefix, hash)?;
                if prefix.limit() != 0 || digest(hash.clone())? != pin.history.digest {
                    return Err(CHANGED.into());
                }
                len += pin.history.bytes;
                allow_empty = pin.history.count == 0;
                index = pinned;
            }
        }
        let mut prefix = None;
        let mut users = BTreeMap::new();
        let mut custom_turns = HashSet::new();
        let mut line = String::new();
        loop {
            line.clear();
            let size = input.read_line(&mut line).map_err(|e| e.to_string())?;
            if size == 0 {
                break;
            }
            if !line.ends_with('\n') {
                return Err("Pi session has an incomplete last entry".into());
            }
            len += size as u64;
            hash.update(line.as_bytes());
            let row = Row::parse(&line, selection.is_some() || followup.is_some())?;
            if selection.is_some() && row.is_custom_turn() {
                custom_turns.insert(index.topology.entries.len());
            }
            let kind = row.kind.as_deref().ok_or("Missing Pi session entry type")?;
            let id = row.id.ok_or("Pi session entry has no identity")?;
            let parent = row.parent.ok_or("Invalid Pi session parent")?;
            let position = index.topology.entries.len();
            index.topology.push(kind, Arc::from(id.as_ref()), parent.as_deref())?;
            if let Some((delivered, _)) = &mut followup {
                if kind == "message" {
                    row.message.ok_or(CHANGED)?.verify_delivery(&id, delivered)?;
                }
            } else if let (Some((text, planner)), Some(message)) = (selection, row.message) {
                if kind == "message" && message.role.as_deref() == Some("user")
                    && !message.planner_context.as_ref().is_some_and(|context| context.is_review())
                {
                    users.insert(position, message.project(text, planner));
                }
            }
            index.leaf_timestamp.clear();
            index.leaf_timestamp.push_str(
                row.timestamp.as_deref().unwrap_or(MISSING_TIMESTAMP),
            );
            if let Some(cut) = retry.filter(|cut| cut.writer_bytes == len) {
                file.verify(hash.clone(), &cut.writer_seal)?;
                boundary = Some((position + 1) as u64);
            }
            if Some((position + 1) as u64) == boundary {
                prefix = Some(History {
                    count: position + 1,
                    bytes: len - file.header_len,
                    digest: digest(hash.clone())?,
                });
            }
        }
        if index.topology.entries.is_empty() && !allow_empty {
            return Err("Pi session has no conversation".into());
        }
        index.topology.mark_active();
        if let Some(seal) = pending {
            file.verify(hash.clone(), seal)?;
        }
        if let Some((mut remaining, seal)) = followup {
            if remaining.next().is_some() || index.topology.entries.iter().any(|entry| !entry.active) {
                return Err(CHANGED.into());
            }
            file.verify(hash.clone(), seal)?;
        }
        let history = History {
            count: index.topology.entries.len(),
            bytes: len - file.header_len,
            digest: digest(hash.clone())?,
        };
        Ok(Self {
            body: hash,
            pin: SessionPin { file, history },
            prefix,
            index,
            users,
            custom_turns,
            handle: input.into_inner(),
            len,
        })
    }

    pub fn seal_after(&self, marker: &str) -> Result<[u8; 20], String> {
        self.pin.file.seal(self.body.clone().chain_update(marker.as_bytes()))
    }

    pub fn require_active(&self, id: &str) -> Result<(), String> {
        let topology = &self.index.topology;
        if !topology.positions.get(id).is_some_and(|&i| topology.entries[i].active) {
            return Err("The selected user turn is no longer active".into());
        }
        Ok(())
    }
}

fn body_hash(mut input: impl BufRead, mut hash: Sha1) -> Result<Sha1, String> {
    loop {
        let chunk = input.fill_buf().map_err(|e| e.to_string())?;
        if chunk.is_empty() {
            return Ok(hash);
        }
        hash.update(chunk);
        let len = chunk.len();
        input.consume(len);
    }
}

#[cfg(not(feature = "fixture"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SessionStamp {
    bytes: u64,
    seal: [u8; 20],
}

// A prewarm may append a few startup preferences. Stream the same exact
// file proof as an edit and return only the bounded suffix for inspection.
#[cfg(not(feature = "fixture"))]
pub(crate) fn session_stamp(
    directory: &Path,
    id: &str,
    cwd: &Path,
    before: Option<SessionStamp>,
) -> Result<(SessionStamp, Vec<u8>), String> {
    let (file, mut reader, _) = SessionFile::open(directory, id, cwd, false)?;
    let bytes = reader.get_ref().metadata().map_err(|e| e.to_string())?.len();
    let end = before.map_or(bytes, |stamp| stamp.bytes);
    let mut prefix = (&mut reader).take(end.checked_sub(file.header_len).ok_or(CHANGED)?);
    let mut body = body_hash(&mut prefix, Sha1::new())?;
    if prefix.limit() != 0 {
        return Err(CHANGED.into());
    }
    let mut appended = Vec::new();
    if let Some(before) = before {
        file.verify(body.clone(), &before.seal)?;
        const MAX_STARTUP: u64 = 64 * 1024;
        if bytes.saturating_sub(end) > MAX_STARTUP {
            return Err(CHANGED.into());
        }
        (&mut reader).take(MAX_STARTUP).read_to_end(&mut appended).map_err(|e| e.to_string())?;
        body.update(&appended);
    }
    if end + appended.len() as u64 != bytes || !reader.fill_buf().map_err(|e| e.to_string())?.is_empty() {
        return Err(CHANGED.into());
    }
    Ok((SessionStamp { bytes, seal: file.seal(body)? }, appended))
}

pub(crate) fn writer_seal(directory: &Path, id: &str, cwd: &Path) -> Result<[u8; 20], String> {
    let (file, input, _) = SessionFile::open(directory, id, cwd, false)?;
    file.seal(body_hash(input, Sha1::new())?)
}

pub(crate) fn verify_edited_session(
    directory: &Path,
    id: &str,
    cwd: &Path,
    expected: &[u8; 20],
) -> Result<Session, String> {
    use std::io::{Seek, SeekFrom};
    let (file, mut input, header) = SessionFile::open(directory, id, cwd, false)?;
    file.verify(body_hash(&mut input, Sha1::new())?, expected)?;
    // A transfer must read the verified handle, not reopen the filename.
    input.seek(SeekFrom::Start(file.header_len)).map_err(|e| e.to_string())?;
    Ok((file.path, input, header))
}

/// Retrying before delivery permits startup metadata after the marker.
/// Seal the whole current writer for the worker, not just that prefix.
pub(crate) fn verify_edit_retry(
    directory: &Path,
    writer: &crate::model::Execution,
    cut: &crate::model::NodeSessionCut,
    fork: Option<(&Path, &crate::model::Execution)>,
) -> Result<[u8; 20], String> {
    let (file, input, _) =
        SessionFile::open(directory, &writer.session_id, Path::new(&writer.worktree), false)?;
    let tree = if let Some((dir, next)) = fork {
        // The transferred writer must be the entire sealed parent, followed
        // only by the child's own progress. Never open a claimed parent path.
        let body = body_hash(input, Sha1::new())?;
        file.verify(body.clone(), &cut.writer_seal)?;
        let tree = EditTree::read(dir, &next.session_id, Path::new(&next.worktree), ReadFor::Fork)?;
        let prefix = tree.prefix.as_ref().ok_or(CHANGED)?;
        if tree.pin.file.parent.as_deref() != crate::native::host_path(&file.path).to_str()
            || prefix.bytes + file.header_len != cut.writer_bytes
            || prefix.digest != digest(body)?
        {
            return Err(CHANGED.into());
        }
        tree
    } else if input.get_ref().metadata().map_err(|e| e.to_string())?.len() == cut.writer_bytes {
        // No progress: hash the exact file without rebuilding its index.
        file.verify(body_hash(input, Sha1::new())?, &cut.writer_seal)?;
        return Ok(cut.writer_seal);
    } else {
        EditTree::read_open(file, input, ReadFor::Retry(cut))?
    };
    // Startup metadata is appendable, not authority to switch to the leaf
    // abandoned by the edit. The last sealed row is the marker itself.
    let marker = tree.prefix.as_ref().ok_or(CHANGED)?.count - 1;
    if !tree.index.topology.entries[marker].active {
        return Err(CHANGED.into());
    }
    tree.pin.file.seal(tree.body)
}

impl SessionPin {
    /// Sealed ancestors need no second tree index: the same managed file,
    /// header and complete body prove the same link and active path.
    pub fn recheck_ancestor(&self) -> Result<(), String> {
        let (file, input, _) =
            SessionFile::open(self.file.directory()?, &self.file.id, &self.file.cwd, false)?;
        if file != self.file || digest(body_hash(input, Sha1::new())?)? != self.history.digest {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub fn recheck_writer(&self, index: WriterIndex) -> Result<EditTree, String> {
        let tree = EditTree::read(
            self.file.directory()?,
            &self.file.id,
            &self.file.cwd,
            ReadFor::Commit(self, index),
        )?;
        if tree.handle.metadata().map_err(|e| e.to_string())?.len() != tree.len {
            return Err(CHANGED.into());
        }
        Ok(tree)
    }
}
