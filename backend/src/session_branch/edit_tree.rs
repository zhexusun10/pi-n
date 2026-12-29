//! Pin and verify Pi writers for edits. Only selection projects user text;
//! commit parses just the drained suffix.
use super::*;
use super::entry::{Message, Projection, Row};
use super::topology::Topology;
use sha1_checked::{Digest, Sha1};
use std::{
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
    body: Sha1,
    pub handle: fs::File,
    pub len: u64,
}

pub(super) enum ReadFor<'a> {
    Selection(&'a str, bool),
    Dispatch(&'a str, DispatchSelector),
    Followup(&'a [ExecutionUser], &'a [u8; 20]),
    /// The dispatch cursor proved the prompt unread. Keep the exact
    /// failure-time leaf, including any prior edits or inherited history.
    PendingInput(&'a [u8; 20]),
    Fork,
    Retry(&'a crate::model::NodeSessionCut),
    Commit(&'a SessionPin, WriterIndex),
}

impl Message<'_> {
    // This is a retention proof, not a text search. Every persisted user
    // must agree with an earlier delivery in order, including its identity.
    fn verify_delivery(
        self,
        id: &str,
        delivered: &mut std::slice::Iter<'_, ExecutionUser>,
    ) -> Result<(), String> {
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
            goal: self.goal.unwrap_or(false),
            has_content,
            matched,
            planner,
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
        let mut dispatch = None;
        let mut bound = false;
        let mut followup = None;
        let mut pending = None;
        let mut allow_empty = false;
        let mut boundary = None;
        let mut retry = None;
        match purpose {
            ReadFor::Selection(text, planner) => selection = Some((text, planner)),
            ReadFor::Dispatch(text, target) => {
                selection = Some((text, false));
                dispatch = Some((target.cursor, target.turn_id.to_string()));
            }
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
        let projection = if selection.is_some() || followup.is_some() {
            Projection::Selection
        } else {
            Projection::Metadata
        };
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
            let row = Row::parse(&line, projection)?;
            let position = index.topology.entries.len();
            index.topology.push(&row)?;
            // Verify the receipt in the same file pass that pins the cut.
            let selected = if let Some((cursor, id)) = &dispatch {
                let end = len - file.header_len;
                let at_input = TurnReceipt::Node(id).select_for_edit(
                    &row, *cursor, end - size as u64, end, bound,
                )?;
                bound |= at_input;
                at_input
            } else {
                row.input.user_message()
            };
            if let Some((delivered, _)) = &mut followup {
                if row.input.persisted_user() {
                    row.message.ok_or(CHANGED)?.verify_delivery(&row.id, delivered)?;
                }
            } else if let Some((text, planner)) = selection.filter(|_| selected) {
                users.insert(position, row.message.ok_or(CHANGED)?.project(text, planner));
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
            handle: input.into_inner(),
            len,
        })
    }

    pub fn seal_after(&self, marker: &str) -> Result<[u8; 20], String> {
        self.pin.file.seal(self.body.clone().chain_update(marker.as_bytes()))
    }

    pub fn require_active(&self, id: &str) -> Result<(), String> {
        if !self.index.topology.is_active(id) {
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
