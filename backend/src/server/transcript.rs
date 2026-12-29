//! Transcript reads use a captured reader and never mutate the Run projection.
use super::*;
use crate::api_contract::{MAX_HYDRATE_RANGES, MAX_HYDRATE_RAW_BYTES};
use crate::store::Reader;
use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

pub(super) struct ExecutionOutputRead {
    reader: Reader,
    run_id: String,
    execution_id: String,
    status: String,
    has_steers: bool,
}

pub(super) fn capture_execution_output(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<ExecutionOutputRead> {
    let run_id: String = argument(body, "runId")?;
    let execution_id: String = argument(body, "executionId")?;
    // Lease before taking the Run mutex. Keep the same database generation
    // from authorization through page reads, without pinning a WAL snapshot.
    let reader = history_reader(&service_data_root(service)?).map_err(ApiError::internal)?;
    match service.runtime.try_lock() {
        Ok(runtime) if runtime.state.run_id == run_id => {
            return execution_output_read_from_state(reader, run_id, execution_id, &runtime.state);
        }
        Ok(_) | Err(std::sync::TryLockError::WouldBlock) => {}
        Err(error) => return Err(ApiError::internal(error)),
    }
    let state = run_queries::projection(service, &reader, &run_id)?;
    execution_output_read_from_state(reader, run_id, execution_id, &state)
}

fn execution_output_read_from_state(
    reader: Reader,
    run_id: String,
    execution_id: String,
    state: &Snapshot,
) -> ApiResult<ExecutionOutputRead> {
    if state.run_id != run_id {
        return Err(ApiError::conflict("Run does not match service"));
    }
    let Some(execution) = state
        .executions
        .iter()
        .chain(&state.mode.compile_view().mergers)
        .find(|execution| execution.id == execution_id)
    else {
        // A Compile transfer owns one immutable Direct log, but no task.
        // Authorize only its exact Run-local ID and never derive new usage.
        if !state.events.iter().any(|event| matches!(
            &event.kind,
            EventKind::ConversationBranched {
                execution_id: id, planner_history_bytes: Some(_), ..
            } if id == &execution_id
        )) {
            return Err(ApiError::missing("Execution not found in run"));
        }
        return Ok(ExecutionOutputRead {
            reader,
            run_id,
            execution_id,
            status: "completed".into(),
            has_steers: false,
        });
    };
    Ok(ExecutionOutputRead {
        reader,
        run_id,
        execution_id,
        status: execution.status.clone(),
        has_steers: state.events.iter().any(|event| {
            matches!(&event.kind, EventKind::Steered { execution_id, .. } if execution_id == &execution.id)
        }),
    })
}

pub(super) fn get_execution_output(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    let read = capture_execution_output(body, service)?;
    read_execution_output(body, read).map_err(Into::into)
}

const MAX_STEER_CACHE_ENTRIES: usize = 256;

struct SteerOffsetCacheEntry {
    scanned_end: usize,
    // A historical prefix must contain the whole tagged record, not just its first byte.
    ranges: BTreeMap<String, Range<usize>>,
}

type SteerOffsetKey = (Uuid, i64, String, String);

struct SteerOffsetCache {
    entries: HashMap<SteerOffsetKey, SteerOffsetCacheEntry>,
    order: std::collections::VecDeque<SteerOffsetKey>,
}

impl SteerOffsetCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: std::collections::VecDeque::new(),
        }
    }

    fn invalidate(&mut self, run_id: Option<&str>) {
        match run_id {
            Some(target) => {
                self.entries.retain(|(_, _, r, _), _| r != target);
                self.order.retain(|(_, _, r, _)| r != target);
            }
            None => {
                self.entries.clear();
                self.order.clear();
            }
        }
    }
}

fn steer_offset_cache() -> &'static Mutex<SteerOffsetCache> {
    static CACHE: OnceLock<Mutex<SteerOffsetCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(SteerOffsetCache::new()))
}

pub(crate) fn invalidate_steer_offset_cache(run_id: Option<&str>) {
    if let Ok(mut cache) = steer_offset_cache().lock() {
        cache.invalidate(run_id);
    }
}

fn cached_steer_offsets(
    store: &Reader,
    run_id: &str,
    execution_id: &str,
    end: usize,
) -> Result<BTreeMap<String, usize>, String> {
    // Append-only growth preserves all prior offsets, in-place repair does not.
    let key = (store.generation(), store.head_stamp()?.repairs, run_id.to_owned(), execution_id.to_owned());
    let (cached_end, mut ranges) = {
        let guard = steer_offset_cache().lock().map_err(|e| e.to_string())?;
        if let Some(entry) = guard.entries.get(&key) {
            if entry.scanned_end >= end {
                return Ok(entry
                    .ranges
                    .iter()
                    .filter(|(_, range)| range.end <= end)
                    .map(|(req, range)| (req.clone(), range.start))
                    .collect());
            }
            (entry.scanned_end, entry.ranges.clone())
        } else {
            (0, BTreeMap::new())
        }
    };

    let delta = store.execution_steer_ranges_from(run_id, execution_id, cached_end, end)?;
    for (req, range) in delta {
        ranges.entry(req).or_insert(range);
    }

    if let Ok(mut guard) = steer_offset_cache().lock() {
        if let Some(entry) = guard.entries.get_mut(&key) {
            if end > entry.scanned_end {
                entry.scanned_end = end;
                entry.ranges = ranges.clone();
            }
        } else {
            while guard.entries.len() >= MAX_STEER_CACHE_ENTRIES {
                if let Some(oldest) = guard.order.pop_front() {
                    guard.entries.remove(&oldest);
                } else {
                    break;
                }
            }
            guard.order.push_back(key.clone());
            guard.entries.insert(
                key,
                SteerOffsetCacheEntry {
                    scanned_end: end,
                    ranges: ranges.clone(),
                },
            );
        }
    }

    Ok(ranges
        .into_iter()
        .map(|(req, range)| (req, range.start))
        .collect())
}

pub(super) fn parse_hydrate_ranges(
    body: &serde_json::Value,
    max_end: usize,
) -> Result<Option<Vec<(usize, usize)>>, String> {
    let Some(raw_ranges) = body.get("ranges") else {
        return Ok(None);
    };
    let Some(items) = raw_ranges.as_array() else {
        return Err("Invalid hydrate ranges".into());
    };
    if items.is_empty() {
        return Ok(None);
    }
    if items.len() > MAX_HYDRATE_RANGES {
        return Err("Too many hydrate ranges".into());
    }
    let mut spans = Vec::with_capacity(items.len());
    for item in items {
        let Some(pair) = item.as_array() else {
            return Err("Invalid hydrate range entry".into());
        };
        if pair.len() != 2 {
            return Err("Invalid hydrate range entry".into());
        }
        let start = pair[0]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("Invalid hydrate range start")?;
        let end = pair[1]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or("Invalid hydrate range end")?;
        let clamped_end = end.min(max_end);
        if start >= clamped_end {
            continue;
        }
        spans.push((start, clamped_end));
    }
    if spans.is_empty() {
        return Ok(Some(Vec::new()));
    }
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    let mut total_bytes = 0usize;
    for (start, end) in spans {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                let extra = end.saturating_sub(last.1);
                if total_bytes.saturating_add(extra) > MAX_HYDRATE_RAW_BYTES {
                    return Err("Hydrate range exceeds byte budget".into());
                }
                total_bytes += extra;
                last.1 = last.1.max(end);
                continue;
            }
        }
        let len = end - start;
        if total_bytes.saturating_add(len) > MAX_HYDRATE_RAW_BYTES {
            return Err("Hydrate range exceeds byte budget".into());
        }
        total_bytes += len;
        merged.push((start, end));
    }
    Ok(Some(merged))
}

pub(super) fn parse_requested_projection(
    body: &serde_json::Value,
    settled: bool,
) -> Result<Option<crate::compact_transcript::TranscriptProjection>, String> {
    use crate::compact_transcript::TranscriptProjection::{CardShell, Summary};
    match body.get("projection") {
        None => Ok(None),
        Some(_) if body["full"] == true || body.get("ranges").is_some() => {
            Err("Cannot combine a transcript projection with a full or range read".into())
        }
        Some(value) if value == "summary" => Ok(Some(Summary)),
        Some(value) if value == "cards" => Ok(settled.then_some(CardShell)),
        _ => Err("Unsupported transcript projection".into()),
    }
}

pub(super) fn read_execution_output(
    body: &serde_json::Value,
    read: ExecutionOutputRead,
) -> Result<serde_json::Value, String> {
    let offset: usize = body
        .get("offset")
        .map(|_| argument(body, "offset"))
        .transpose()?
        .unwrap_or(0);
    let tail = body
        .get("tail")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let before: Option<usize> = body
        .get("before")
        .map(|_| argument(body, "before"))
        .transpose()?;
    let settled = read.status != "running";
    let projection = parse_requested_projection(body, settled)?;
    let store = read.reader;
    store.ensure_not_deleted(&read.run_id)?;
    let total = store.log_bytes(&read.run_id, &read.execution_id)?;
    let end = body
        .get("endOffset")
        .map(|_| argument::<usize>(body, "endOffset"))
        .transpose()?
        .unwrap_or(total)
        .min(total);

    if let Some(ranges) = parse_hydrate_ranges(body, end)? {
        let mut content = String::new();
        let mut min_start = end;
        let mut max_end = 0usize;
        for (range_start, range_end) in ranges {
            min_start = min_start.min(range_start);
            max_end = max_end.max(range_end);
            let raw_page = store.execution_log_page(
                &read.run_id,
                &read.execution_id,
                range_start,
                range_end - range_start,
            )?;
            content.push_str(&crate::compact_transcript::hydrate_raw_slice(
                &raw_page.content,
                raw_page.start_offset,
            ));
        }
        if min_start > max_end {
            min_start = 0;
        }
        return serde_json::to_value(crate::api_contract::ExecutionOutputPage {
            run_id: read.run_id,
            execution_id: read.execution_id,
            content,
            start_offset: min_start,
            next_offset: max_end,
            total_bytes: end,
            complete: true,
            status: read.status,
            steer_offsets: None,
            steer_offsets_authoritative: None,
            projection: Some("hydrated".into()),
        })
        .map_err(|e| e.to_string());
    }

    const MAX_FULL_OUTPUT_BYTES: usize = 64 * 1024 * 1024;
    let max_limit = if projection.is_some() {
        2 * 1024 * 1024
    } else {
        1024 * 1024
    };
    let limit = if settled
        && body.get("full").and_then(serde_json::Value::as_bool) == Some(true)
    {
        MAX_FULL_OUTPUT_BYTES
    } else {
        body.get("limit")
            .map(|_| argument::<usize>(body, "limit"))
            .transpose()?
            .unwrap_or(256 * 1024)
            .clamp(4, max_limit)
    };
    let mut page = if let Some(proj) = projection {
        if tail {
            let target_end = before.unwrap_or(end).min(end);
            let compact_limit = limit.clamp(4, 2 * 1024 * 1024);
            let mut aligned_end: Option<usize> = None;
            let (content, start_offset) =
                crate::compact_transcript::compact_tail_pages_with_options(
                    target_end,
                    compact_limit,
                    proj,
                    settled,
                    |cursor, raw_limit| {
                        let raw_page = store.execution_log_tail_page(
                            &read.run_id,
                            &read.execution_id,
                            cursor,
                            raw_limit,
                        )?;
                        if aligned_end.is_none() {
                            aligned_end = Some(raw_page.next_offset);
                        }
                        Ok((raw_page.start_offset, raw_page.content))
                    },
                )?;
            let next_offset = aligned_end.unwrap_or(target_end);
            crate::store::LogPage {
                content,
                start_offset,
                next_offset,
                total_bytes: end,
                complete: next_offset == end,
            }
        } else {
            if offset > end {
                return Err("Invalid prefix output offset".into());
            }
            let raw_limit = (4 * 1024 * 1024usize).min(end - offset);
            let raw_page =
                store.execution_log_page(&read.run_id, &read.execution_id, offset, raw_limit)?;
            let reached_eof = raw_page.next_offset == end;
            let (content, next_offset) = if !reached_eof
                && !raw_page.content.contains('\n')
                && raw_page.content.trim_start().starts_with('{')
            {
                // A single JSONL line exceeded the 4 MiB forward ceiling.
                // Stream forward in bounded chunks (O(1) RAM) until its
                // terminating newline so the next poll never starts mid-line
                // and leaks trailing JSON/base64 as plaintext.
                let mut skip_cursor = raw_page.next_offset;
                while skip_cursor < end {
                    let step = crate::compact_transcript::COMPACT_RAW_CHUNK_BYTES
                        .min(end - skip_cursor);
                    let extra = store.execution_log_page(
                        &read.run_id,
                        &read.execution_id,
                        skip_cursor,
                        step,
                    )?;
                    if extra.content.is_empty() {
                        break;
                    }
                    if let Some(nl) = extra.content.find('\n') {
                        skip_cursor = extra.start_offset + nl + 1;
                        break;
                    }
                    if extra.next_offset <= skip_cursor {
                        break;
                    }
                    skip_cursor = extra.next_offset;
                }
                (String::new(), skip_cursor)
            } else {
                let (content, consumed) =
                    crate::compact_transcript::compact_forward_chunk_with_options(
                        &raw_page.content,
                        raw_page.start_offset,
                        reached_eof,
                        proj,
                        settled,
                    );
                (content, raw_page.start_offset + consumed)
            };
            crate::store::LogPage {
                content,
                start_offset: raw_page.start_offset,
                next_offset,
                total_bytes: end,
                complete: next_offset == end,
            }
        }
    } else if tail {
        store.execution_log_tail_page(
            &read.run_id,
            &read.execution_id,
            before.unwrap_or(end).min(end),
            limit,
        )?
    } else {
        if offset > end {
            return Err("Invalid prefix output offset".into());
        }
        store.execution_log_page(
            &read.run_id,
            &read.execution_id,
            offset,
            limit.min(end - offset),
        )?
    };
    page.total_bytes = end;
    page.complete = page.next_offset == end;
    let (steer_offsets, steer_offsets_authoritative) = if read.has_steers {
        let offsets =
            cached_steer_offsets(&store, &read.run_id, &read.execution_id, end)?;
        let authoritative = !settled || !offsets.is_empty();
        (Some(offsets), Some(authoritative))
    } else {
        (None, None)
    };
    serde_json::to_value(crate::api_contract::ExecutionOutputPage {
        run_id: read.run_id,
        execution_id: read.execution_id,
        content: page.content,
        start_offset: page.start_offset,
        next_offset: page.next_offset,
        total_bytes: page.total_bytes,
        complete: page.complete,
        status: read.status,
        steer_offsets,
        steer_offsets_authoritative,
        projection: projection.map(|p| p.as_str().to_string()),
    })
    .map_err(|e| e.to_string())
}
