use super::{store_write_guard, CommittedEvent, Store};
use crate::model::{accumulate_live_metrics, append_preview, EventKind, Execution, ExecutionMetrics, MetricStream, Snapshot};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufReader, Cursor, Read};
use std::ops::Range;

// Bulk inserts keep their read-friendly 32 KiB blocks. Only grow small
// tails: a 4 KiB WITHOUT ROWID page holds ~1002 local payload bytes, including
// both UUIDs, offsets and record headers. Larger UPDATEs rewrite overflow pages.
const CHUNK_BYTES: usize = 32 * 1024;
const MUTABLE_TAIL_BYTES: usize = 896;
const LOG_TAIL: &str = "SELECT offset,bytes FROM execution_logs
    WHERE execution_id=?1 AND run_id=?2 ORDER BY offset DESC LIMIT 1";

fn floor_boundary(text: &str, mut offset: usize) -> usize {
    offset = offset.min(text.len());
    while !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

fn insert_chunks(
    db: &Connection,
    run: &str,
    id: &str,
    start: usize,
    text: &str,
) -> Result<(), String> {
    let mut insert = db.prepare_cached(
        "INSERT INTO execution_logs(run_id,execution_id,offset,bytes,text) VALUES(?1,?2,?3,?4,?5)"
    ).map_err(|e| e.to_string())?;
    let mut pos = 0;
    while pos < text.len() {
        let end = floor_boundary(text, pos.saturating_add(CHUNK_BYTES));
        insert
            .execute(params![
                run,
                id,
                (start + pos) as i64,
                (end - pos) as i64,
                &text[pos..end]
            ])
            .map_err(|e| e.to_string())?;
        pos = end;
    }
    Ok(())
}

/// Pack tiny packets across commits without reopening a large tool result.
/// Committed UTF-8 offsets stay valid as the mutable tail grows.
pub(super) fn append_chunks(
    db: &Connection,
    run: &str,
    id: &str,
    mut start: usize,
    mut text: &str,
) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    if start == 0 {
        return insert_chunks(db, run, id, start, text);
    }
    let last = {
        let mut stmt = db.prepare_cached(LOG_TAIL).map_err(|e| e.to_string())?;
        stmt.query_row(params![id, run], |row| {
            Ok((row.get::<_, usize>(0)?, row.get::<_, usize>(1)?))
        })
        .optional()
        .map_err(|e| e.to_string())?
    };
    if let Some((offset, bytes)) = last {
        if bytes < MUTABLE_TAIL_BYTES && offset.checked_add(bytes) == Some(start) {
            let end = floor_boundary(text, MUTABLE_TAIL_BYTES - bytes);
            if end > 0 {
                let mut update = db
                    .prepare_cached(
                        "UPDATE execution_logs SET bytes=bytes+?1,text=text||?2 WHERE execution_id=?3 AND run_id=?4 AND offset=?5",
                    )
                    .map_err(|e| e.to_string())?;
                update
                    .execute(params![end, &text[..end], id, run, offset])
                    .map_err(|e| e.to_string())?;
                start += end;
                text = &text[end..];
            }
        }
    }
    insert_chunks(db, run, id, start, text)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
    pub content: String,
    pub start_offset: usize,
    pub next_offset: usize,
    pub total_bytes: usize,
    pub complete: bool,
}

/// Update live output and derived changes only after its transaction commits.
/// Returns `true` if the chunk changed the execution's live metrics.
pub(super) fn apply_output(
    store: &Store,
    state: &mut Snapshot,
    id: &str,
    text: &str,
    bytes: usize,
    observe: &mut impl FnMut(CommittedEvent<'_>),
) -> bool {
    let Some((position, execution)) = state
        .executions
        .iter_mut()
        .chain(state.mode.mergers_mut())
        .enumerate()
        .find(|(_, e)| e.id == id)
    else {
        return false;
    };
    let previous_pid = execution.pid;
    let first_bytes = execution.output_bytes == 0 && bytes != 0;
    let metrics_changed = {
        let mut streams = store.metric_streams.borrow_mut();
        let offset = bytes - text.len();
        if offset == 0 { streams.insert(id.to_owned(), MetricStream::default()); }
        if let Some(stream) = streams.get_mut(id).filter(|s| s.bytes == offset) {
            let previous = stream.push(text).then(|| stream.live(execution)).flatten();
            if let Some(old) = &previous {
                let applied = state.run_metrics.as_mut().zip(state.indexes.metric_context_index.as_mut())
                    .and_then(|(totals, index)| totals.advance_execution(index, position, execution, old));
                if applied.is_none() { state.indexes.metric_context_index = None; }
            }
            append_preview(execution, text, bytes);
            // An arbitrary partial record cannot grow the live cursor forever.
            if stream.partial.len() > 128 * 1024 { streams.remove(id); }
            previous.is_some()
        } else {
            streams.remove(id);
            let changed = accumulate_live_metrics(execution, text);
            if changed { state.indexes.metric_context_index = None; }
            append_preview(execution, text, bytes);
            changed
        }
    };
    if metrics_changed || previous_pid != execution.pid || first_bytes {
        store.invalidate_checkpoint_hint();
    }
    // End the mutable borrow before looking up the Run's source. Reuse the
    // exact indexed writer without cloning a path for every output chunk.
    let execution = state.executions.get(position)
        .unwrap_or_else(|| &state.mode.compile_view().mergers[position - state.executions.len()]);
    observe(CommittedEvent::Output {
        run: &state.run_id,
        execution,
        repository: state.repository().unwrap_or_default(),
        text,
    });
    metrics_changed
}

fn execution_log_end(stmt: &mut rusqlite::Statement<'_>, run: &str, id: &str) -> Result<usize, String> {
    let last = stmt.query_row(
        params![id, run], |row| Ok((row.get::<_, usize>(0)?, row.get::<_, usize>(1)?)),
    ).optional().map_err(|error| error.to_string())?;
    let Some((offset, bytes)) = last else {
        return Ok(0);
    };
    offset
        .checked_add(bytes)
        .filter(|end| i64::try_from(*end).is_ok())
        .ok_or_else(|| "Corrupt execution log byte range".into())
}

fn read_log_range(
    db: &Connection,
    run: &str,
    id: &str,
    start: usize,
    offset: usize,
    end: usize,
) -> Result<(String, usize), String> {
    let mut stmt = db.prepare_cached(
        "SELECT offset,bytes,text FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset>=?3 AND offset<?4 ORDER BY offset",
    ).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![id, run, start, end])
        .map_err(|e| e.to_string())?;
    let mut content = String::new();
    let mut next = offset;
    let mut expected_start = start;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let block_start = row.get::<_, usize>(0).map_err(|e| e.to_string())?;
        let bytes = row.get::<_, usize>(1).map_err(|e| e.to_string())?;
        // SQLite owns the text until the next row. Copy only its page slice.
        let value = row.get_ref(2).map_err(|e| e.to_string())?;
        let text = value.as_str().map_err(|e| e.to_string())?;
        if text.len() != bytes || block_start != expected_start {
            return Err("Corrupt execution log".into());
        }
        expected_start = block_start
            .checked_add(bytes)
            .ok_or("Corrupt execution log byte range")?;
        let from = next.saturating_sub(block_start);
        let to = floor_boundary(text, end.saturating_sub(block_start));
        if to < from || !text.is_char_boundary(from) {
            return Err("Invalid output offset".into());
        }
        content.push_str(&text[from..to]);
        next = block_start + to;
        if to < bytes {
            return Ok((content, next));
        }
    }
    // A short page is legitimate at a UTF-8 boundary, but a gap is corruption.
    if next < end {
        return Err("Corrupt execution log: missing byte range".into());
    }
    Ok((content, next))
}

impl Store {
    pub fn log_bytes(&self, run: &str, id: &str) -> Result<usize, String> {
        let mut stmt = self.connection.prepare_cached(LOG_TAIL).map_err(|e| e.to_string())?;
        execution_log_end(&mut stmt, run, id)
    }

    // Replay already knows every execution ID. Reuse one indexed tail seek per
    // attempt in the replay transaction, without visiting all historical chunks.
    pub(super) fn restore_log_bytes(&self, state: &mut Snapshot) -> Result<(), String> {
        let mut stmt = self.connection.prepare_cached(LOG_TAIL).map_err(|e| e.to_string())?;
        for execution in state.executions.iter_mut().chain(state.mode.mergers_mut()) {
            let end = execution_log_end(&mut stmt, &state.run_id, &execution.id)?;
            execution.output_bytes = execution.output_bytes.max(end);
            execution.output = String::new();
        }
        Ok(())
    }

    pub(super) fn append_logs(
        &self,
        state: &mut Snapshot,
        kinds: Vec<EventKind>,
        mut observe: impl FnMut(CommittedEvent<'_>),
    ) -> Result<bool, String> {
        if kinds.is_empty() {
            return Ok(false);
        }
        let count = kinds.len();
        // Coalesce tiny stdout packets within the bounded writer batch; one
        // character per event must not become one database row per character.
        let mut texts: HashMap<String, String> = HashMap::new();
        for kind in kinds {
            let EventKind::Output { execution_id, text } = kind else {
                return Err("Expected output batch".into());
            };
            texts.entry(execution_id).or_default().push_str(&text);
        }
        let mut offsets = HashMap::with_capacity(texts.len());
        let mut trace = super::WriteTrace::start();
        {
            let _write_guard = store_write_guard()?;
            trace.acquired();
            self.ensure_not_deleted(&state.run_id)?;
            let tx = self
                .connection
                .unchecked_transaction()
                .map_err(|e| e.to_string())?;
            for (execution_id, text) in &texts {
                let cached = self.execution_offsets.borrow().get(execution_id).copied();
                let offset = match cached {
                    Some(offset) => offset,
                    None => self.log_bytes(&state.run_id, execution_id)?,
                };
                append_chunks(&tx, &state.run_id, execution_id, offset, text)?;
                offsets.insert(execution_id.clone(), offset + text.len());
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        trace.finish("logs", count);
        // Neither cursors nor the live projection advance before COMMIT, and
        // derived projection/file-change/metrics work never holds STORE_WRITE_LOCK.
        let mut metrics_changed = false;
        for (execution_id, text) in texts {
            metrics_changed |= apply_output(
                self, state, &execution_id, &text, offsets[&execution_id], &mut observe,
            );
        }
        // Live output folds usage into the running attempt's metrics, so the
        // session totals must reflect it before the terminal event arrives.
        if metrics_changed && state.indexes.metric_context_index.is_none() {
            state.rebuild_run_metrics();
        }
        self.execution_offsets.borrow_mut().extend(offsets);
        self.note_appended(state, count, false);
        Ok(metrics_changed)
    }

    pub fn forget_log_cursor(&self, id: &str) {
        self.execution_offsets.borrow_mut().remove(id);
        self.metric_streams.borrow_mut().remove(id);
    }

    pub(crate) fn terminal_metrics(&self, run: &str, exec: &Execution, expected: usize, tail: &str) -> Result<ExecutionMetrics, String> {
        let stored = self.log_bytes(run, &exec.id)?;
        let mut stream = MetricStream::default();
        if stored != expected {
            if exec.output.len() != expected || stored != 0 {
                return Err(format!("Completion log for {} has {stored} bytes; expected {expected}; refusing incomplete terminal evidence", exec.id));
            }
            stream.push(&exec.output);
        } else if let Some(cached) = self.metric_streams.borrow().get(&exec.id).filter(|s| s.bytes == expected && !exec.output.is_empty()) {
            stream = cached.clone();
        } else {
            while stream.bytes < expected {
                let page = self.execution_log_page(run, &exec.id, stream.bytes, 256 * 1024)?;
                if page.total_bytes != expected || page.content.is_empty() {
                    return Err("Completion log changed; refusing incomplete terminal evidence".into());
                }
                stream.push(&page.content);
            }
        }
        Ok(stream.finish(tail, exec.started_at, crate::model::now()))
    }

    pub fn execution_log_page(
        &self,
        run: &str,
        id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<LogPage, String> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let total = self.log_bytes(run, id)?;
        if offset > total {
            return Err("Invalid output offset".into());
        }
        if offset == total {
            return Ok(LogPage {
                content: String::new(),
                start_offset: offset,
                next_offset: offset,
                total_bytes: total,
                complete: true,
            });
        }
        let start: usize = tx.query_row(
            "SELECT offset FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset<=?3 ORDER BY offset DESC LIMIT 1",
            params![id, run, offset as i64], |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        let end = offset.saturating_add(limit).min(total);
        let (content, next) = read_log_range(&tx, run, id, start, offset, end)?;
        Ok(LogPage {
            content,
            start_offset: offset,
            next_offset: next,
            total_bytes: total,
            complete: next == total,
        })
    }

    /// Read a bounded tail of a log. The returned start offset is aligned to a
    /// stored chunk boundary (and includes one preceding chunk when possible),
    /// so callers can prepend older pages without losing a line split at the
    /// edge of the window.
    pub fn execution_log_tail_page(
        &self,
        run: &str,
        id: &str,
        before: usize,
        limit: usize,
    ) -> Result<LogPage, String> {
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let total = self.log_bytes(run, id)?;
        let end = before.min(total);
        if end == 0 {
            return Ok(LogPage {
                content: String::new(),
                start_offset: 0,
                next_offset: 0,
                total_bytes: total,
                complete: total == 0,
            });
        }
        let candidate = end.saturating_sub(limit);
        let chunk_start: usize = tx.query_row(
            "SELECT offset FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset<=?3 ORDER BY offset DESC LIMIT 1",
            params![id, run, candidate as i64], |r| r.get::<_, usize>(0),
        ).map_err(|e| e.to_string())?;
        let start: usize = tx.query_row(
            "SELECT offset FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset<?3 ORDER BY offset DESC LIMIT 1",
            params![id, run, chunk_start as i64], |r| r.get::<_, usize>(0),
        ).optional().map_err(|e| e.to_string())?.unwrap_or(chunk_start);
        let (content, next) = read_log_range(&tx, run, id, start, start, end)?;
        // Keep the complete byte range, including a possible leading JSONL
        // fragment. Dropping through its newline can drop an entire tool result
        // and can return a non-progressing empty page for a long record.
        Ok(LogPage {
            content,
            start_offset: start,
            next_offset: next,
            total_bytes: total,
            complete: next == total,
        })
    }

    /// None means the log cannot prove absence of a turn. An empty map, in
    /// contrast, is a complete sealed log with no tagged user turns.
    pub(crate) fn sealed_execution_steer_offsets(
        &self,
        run: &str,
        id: &str,
        bytes: usize,
    ) -> Result<Option<BTreeMap<String, usize>>, String> {
        if bytes == 0 || i64::try_from(bytes).is_err() {
            return Ok(None);
        }
        // A tail seek misses interior gaps. Verify the entire layout without
        // fetching log bodies, on the same snapshot as the tagged-turn scan.
        let tx = self.connection.unchecked_transaction().map_err(|e| e.to_string())?;
        let complete: bool = tx
            .query_row(
                "SELECT coalesce(sum(stored) = ?3
                            AND min(offset = expected AND bytes > 0 AND bytes = stored), 0)
                 FROM (SELECT offset, bytes, octet_length(text) AS stored,
                              lag(offset + bytes, 1, 0) OVER (ORDER BY offset) AS expected
                       FROM execution_logs WHERE execution_id = ?1 AND run_id = ?2)",
                params![id, run, bytes],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !complete {
            return Ok(None);
        }
        // A torn user turn can end before its request ID. Raw stdout can
        // acquire a newline even if the JSON object was never finished.
        let (block, start) = self.log_line_start(run, id, bytes - 1)?;
        let (record, _) = self.read_log_record::<serde::de::IgnoredAny>(run, id, block, start, bytes)?;
        if record.is_none() {
            // Only allow a terminated, non-object diagnostic. If one block
            // of lookahead cannot establish that, don't infer nonconsumption.
            if self.log_line_start(run, id, bytes)?.1 != bytes {
                return Ok(None);
            }
            let end = start.saturating_add(CHUNK_BYTES).min(bytes);
            let (head, next) = read_log_range(&tx, run, id, block, start, end)?;
            let head = head.trim_start();
            if head.starts_with('{') || (head.is_empty() && next < bytes) {
                return Ok(None);
            }
        }
        self.execution_steer_offsets(run, id, bytes).map(Some)
    }

    /// Return the exact UTF-8 byte offset of each `piNRequestId`-tagged
    /// user turn in `0..end_offset`. Only records with a candidate marker
    /// (possibly split across chunks) need to be parsed.
    pub fn execution_steer_offsets(
        &self,
        run: &str,
        id: &str,
        end_offset: usize,
    ) -> Result<BTreeMap<String, usize>, String> {
        self.execution_steer_offsets_from(run, id, 0, end_offset)
    }

    /// Resume at the start of any record that was incomplete on the previous read.
    pub fn execution_steer_offsets_from(
        &self,
        run: &str,
        id: &str,
        from_offset: usize,
        end_offset: usize,
    ) -> Result<BTreeMap<String, usize>, String> {
        Ok(self
            .execution_steer_ranges_from(run, id, from_offset, end_offset)?
            .into_iter()
            .map(|(request, range)| (request, range.start))
            .collect())
    }

    pub(crate) fn execution_steer_ranges_from(
        &self,
        run: &str,
        id: &str,
        from_offset: usize,
        end_offset: usize,
    ) -> Result<BTreeMap<String, Range<usize>>, String> {
        let mut ranges = BTreeMap::new();
        if from_offset >= end_offset {
            return Ok(ranges);
        }
        let (scan_start, resume) = self.log_line_start(run, id, from_offset)?;
        // Even when the key straddles two blocks, either RequestId is intact
        // on the right or piN is intact near the end of the left block.
        let mut stmt = self.connection.prepare(
            "SELECT offset, text FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset>=?3 AND offset<?4 \
             AND (instr(text, 'RequestId')>0 OR instr(substr(text, -16), 'piN')>0) \
             ORDER BY offset",
        ).map_err(|e| e.to_string())?;
        let mut candidates = stmt
            .query(params![id, run, scan_start, end_offset])
            .map_err(|e| e.to_string())?;
        let mut scanned = resume;
        while let Some(row) = candidates.next().map_err(|e| e.to_string())? {
            let block: usize = row.get(0).map_err(|e| e.to_string())?;
            let text = row
                .get_ref(1)
                .map_err(|e| e.to_string())?
                .as_str()
                .map_err(|e| e.to_string())?;
            let mut pos = block;
            for part in text[..floor_boundary(text, end_offset - block)].split_inclusive('\n') {
                let start = pos;
                pos += part.len();
                let continues = !part.ends_with('\n') && pos < end_offset;
                if start < scanned || !possible_steer_key(part, start == block, continues) {
                    continue;
                }
                let (first_block, line_start) = if start == block {
                    self.log_line_start(run, id, start)?
                } else {
                    (block, start)
                };
                let (event, line_end) = if line_start == start && !continues {
                    let line = part.trim_end();
                    (serde_json::from_str::<TaggedTurn>(line).ok(), start + line.len())
                } else {
                    self.read_log_record(run, id, first_block, line_start, end_offset)?
                };
                scanned = line_end;
                let Some(turn) = event else { continue };
                if matches!(turn.kind.as_str(), "message_start" | "message_end")
                    && turn.message.role == "user"
                    && !turn.request_id.is_empty()
                {
                    ranges.entry(turn.request_id).or_insert(line_start..line_end);
                }
            }
        }
        Ok(ranges)
    }

    // OutputBuffer can serialize the ID after an entire image. Stream just
    // this record and let serde skip the content regardless of key order.
    fn read_log_record<T: serde::de::DeserializeOwned>(
        &self,
        run: &str,
        id: &str,
        first_block: usize,
        start: usize,
        end: usize,
    ) -> Result<(Option<T>, usize), String> {
        let mut chunks = self
            .connection
            .prepare_cached(
                "SELECT offset,text FROM execution_logs WHERE execution_id=?1 AND run_id=?2
                 AND offset>=?3 AND offset<?4 ORDER BY offset",
            )
            .map_err(|e| e.to_string())?;
        let mut line = LogLine {
            rows: chunks
                .query(params![id, run, first_block, end])
                .map_err(|e| e.to_string())?,
            chunk: Cursor::default(),
            offset: start,
            end,
            json_end: start,
        };
        let record = match serde_json::from_reader(BufReader::new(&mut line)) {
            Ok(value) => Some(value),
            Err(e) if e.is_io() => return Err(e.to_string()),
            Err(_) => None, // Non-event text or a prefix ending inside the record.
        };
        Ok((record, line.json_end))
    }

    /// Return the block and byte offset of the last line starting at or before `at`.
    fn log_line_start(&self, run: &str, id: &str, at: usize) -> Result<(usize, usize), String> {
        if at == 0 {
            return Ok((0, 0));
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT offset,text FROM execution_logs WHERE execution_id=?1 AND run_id=?2 AND offset<?3
             AND (offset+bytes>?3 OR instr(text,char(10))>0) ORDER BY offset DESC",
        ).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![id, run, at])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let block: usize = row.get(0).map_err(|e| e.to_string())?;
            let bytes = row
                .get_ref(1)
                .map_err(|e| e.to_string())?
                .as_bytes()
                .map_err(|e| e.to_string())?;
            if let Some(nl) = bytes[..bytes.len().min(at - block)]
                .iter()
                .rposition(|&b| b == b'\n')
            {
                return Ok((block, block + nl + 1));
            }
        }
        Ok((0, 0))
    }
}

fn possible_steer_key(part: &str, first: bool, continues: bool) -> bool {
    const KEY: &str = "\"piNRequestId\"";
    const SPLIT: usize = "\"piN".len();
    // Avoid re-reading a large tool result just because it mentions another
    // RequestId field or happens to contain the letters piN near a block edge.
    part.contains(KEY)
        || (first && (1..SPLIT).any(|cut| part.starts_with(&KEY[cut..])))
        || (continues && (SPLIT..KEY.len()).any(|cut| part.ends_with(&KEY[..cut])))
}

#[derive(serde::Deserialize)]
struct TaggedTurn {
    #[serde(rename = "piNRequestId")]
    request_id: String,
    #[serde(rename = "type")]
    kind: String,
    message: TurnMessage,
}

#[derive(serde::Deserialize)]
struct TurnMessage {
    role: String,
}

/// Feed serde one JSONL record without materializing a multi-MiB attachment.
struct LogLine<'stmt> {
    rows: rusqlite::Rows<'stmt>,
    chunk: Cursor<String>,
    offset: usize,
    end: usize,
    // Exclude trailing whitespace so a prefix ending at `}` is sufficient.
    json_end: usize,
}

impl Read for LogLine<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while self.chunk.position() as usize == self.chunk.get_ref().len() && self.offset < self.end
        {
            let Some(row) = self.rows.next().map_err(io::Error::other)? else {
                return Ok(0);
            };
            let block: usize = row.get(0).map_err(io::Error::other)?;
            let mut text: String = row.get(1).map_err(io::Error::other)?;
            let start = self
                .offset
                .checked_sub(block)
                .filter(|&pos| text.is_char_boundary(pos))
                .ok_or_else(|| io::Error::other("Invalid log block offset"))?;
            text.truncate(floor_boundary(&text, self.end - block));
            if let Some(nl) = text[start..].find('\n') {
                text.truncate(start + nl);
                self.end = block + text.len();
            }
            self.json_end = self.json_end.max(block + text.trim_end().len());
            self.offset = block + text.len();
            self.chunk = Cursor::new(text);
            self.chunk.set_position(start as u64);
        }
        self.chunk.read(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Store {
        pub(crate) fn remove_log_block_for_test(&self, run: &str, id: &str, offset: usize) {
            let removed = self.connection.execute(
                "DELETE FROM execution_logs WHERE run_id=?1 AND execution_id=?2 AND offset=?3",
                params![run, id, offset],
            ).unwrap();
            assert_eq!(removed, 1);
        }
    }

    #[test]
    fn sealed_execution_steer_offsets_require_complete_scoped_output() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let writer = Store::open(&path).unwrap();
        let reader = Store::open_reader(&path).unwrap();
        let offsets = |end| reader.sealed_execution_steer_offsets("run", "attempt", end);
        let mut bytes = 0;
        let mut push = |part: &str| {
            insert_chunks(&writer.connection, "run", "attempt", bytes, part).unwrap();
            bytes += part.len();
            bytes
        };
        let turn = |kind: &str, request: &str| {
            serde_json::json!({
                "type": kind, "piNRequestId": request, "message": {"role":"user", "content":"same"}
            }).to_string()
        };
        let other = format!("{}\n{{\"type\":\n", turn("message_start", "other"));
        insert_chunks(&writer.connection, "run", "other", 0, &other).unwrap();
        assert_eq!(reader.sealed_execution_steer_offsets("run", "other", other.len()).unwrap(), None);
        assert_eq!(offsets(0).unwrap(), None);
        let first = push("{\"type\":\"response\"}\n[stderr] diagnostic\n");
        assert_eq!(offsets(first).unwrap(), Some(BTreeMap::new()));
        let middle = push(&format!("{}\n", turn("message_start", "a")));
        let second = push(&format!("{}\n", turn("message_end", "a")));
        let last = turn("message_start", "b");
        let (prefix, suffix) = last.split_at(last.find("\"piNRequestId\"").unwrap());
        assert_eq!(offsets(push(prefix)).unwrap(), None);
        let end = push(suffix);
        assert_eq!(reader.sealed_execution_steer_offsets("foreign", "attempt", end).unwrap(), None);
        assert_eq!(reader.sealed_execution_steer_offsets("run", "missing", end).unwrap(), None);
        assert_eq!(offsets(end - 1).unwrap(), None);
        assert_eq!(offsets(end + 1).unwrap(), None);
        assert_eq!(
            offsets(end).unwrap(),
            Some(BTreeMap::from([("a".into(), first), ("b".into(), second)]))
        );

        // A shifted block preserves both the byte sum and the tail cursor.
        let db = &writer.connection;
        db.execute(
            "UPDATE execution_logs SET offset=offset+1 WHERE execution_id='attempt' AND offset=?1",
            [middle],
        ).unwrap();
        assert_eq!(offsets(end).unwrap(), None);
        writer.remove_log_block_for_test("run", "attempt", middle + 1);
        assert_eq!(reader.log_bytes("run", "attempt").unwrap(), end);
        assert_eq!(offsets(end).unwrap(), None);
        db.execute("DROP TABLE execution_logs", []).unwrap();
        assert!(offsets(end).is_err());
    }
}
