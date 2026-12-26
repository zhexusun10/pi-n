//! Persist, recover and page Planner turn history.
use super::*;

pub(super) const BACKEND_STOPPED_PLANNING_ERROR: &str =
    "Backend stopped during planning. Saved output is preserved; start a new planning attempt.";
const BACKEND_STOPPED_REVIEW_ERROR: &str = "Backend stopped during post-task Planner review. Saved output is preserved; send a follow-up to continue.";

fn validate_planning_summary(summary: &PlanningSummary) -> Result<(), String> {
    if !is_valid_planning_id(&summary.planning_id)
        || summary
            .run_id
            .as_deref()
            .is_none_or(|id| !is_valid_planning_id(id))
        || summary.repository.as_deref().is_none_or(str::is_empty)
        || summary.goal.is_none()
    {
        return Err("Unsupported or unattributed Planner summary".into());
    }
    Ok(())
}

fn read_planning_summary(bytes: &[u8]) -> Result<PlanningSummary, String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    if value["formatVersion"] != 1 {
        return Err("Unsupported Planner summary format".into());
    }
    let summary: PlanningSummary = serde_json::from_value(value).map_err(|e| e.to_string())?;
    validate_planning_summary(&summary)?;
    Ok(summary)
}

pub(super) fn write_planning_summary(
    directory: &std::path::Path,
    summary: &PlanningSummary,
) -> Result<(), String> {
    validate_planning_summary(summary)?;
    let mut value = serde_json::to_value(summary).map_err(|e| e.to_string())?;
    value["formatVersion"] = serde_json::json!(1);
    let json = serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?;
    let pending = directory.join("summary.pending");
    fs::write(&pending, &json).map_err(|e| e.to_string())?;
    fs::rename(pending, directory.join("summary.json")).map_err(|e| e.to_string())?;
    Ok(())
}

// SQLite already owns this terminal outcome. A sidecar write is retryable
// on startup and must never fail the turn, block dispatch, or fail startup.
pub(super) fn project_committed_planning_summary(directory: &std::path::Path, summary: &PlanningSummary) {
    if let Err(error) = write_planning_summary(directory, summary) {
        eprintln!("Cannot project committed Planner summary {}: {error}", summary.planning_id);
    }
}

pub(super) fn recover_plannings(service: &Arc<Service>) -> Result<(), String> {
    let mut primary = service.runtime.lock().map_err(|e| e.to_string())?;
    let Ok(entries) = fs::read_dir(primary.root.join("planning")) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let directory = entry.path();
        let Some(mut summary) = fs::read(directory.join("summary.json"))
            .ok()
            .and_then(|bytes| read_planning_summary(&bytes).ok())
        else {
            continue;
        };
        // Only interrupted turns and uncommitted failures need recovery. Settled
        // successes need neither ownership lookups nor their original request.
        if !matches!(summary.status.as_deref(), Some("running" | "failed"))
            || directory.file_name().and_then(|s| s.to_str()) != Some(&summary.planning_id)
        {
            continue;
        }
        // Deferred online deletion can leave planning files on disk across a
        // crash/restart; skip tombstoned Runs before reading logs or rewriting
        // summary.json.
        if let Some(run_id) = summary.run_id.as_deref() {
            if !is_valid_planning_id(run_id) || primary.store.run_was_deleted(run_id)? {
                continue;
            }
            // Failure writes the sidecar before the event. Only an exact durable
            // match lets us skip the request file and Run recovery on restart.
            if summary.status.as_deref() == Some("failed")
                && primary.store.terminal_planning_summary(run_id, &summary.planning_id)
                    .is_ok_and(|committed| committed.as_ref() == Some(&summary))
            {
                continue;
            }
        }
        let recorded = primary.store.run_for_planning_id(&summary.planning_id)?;
        let request = fs::read(directory.join("request.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
        let Some(request) = request.filter(|request| {
            request["formatVersion"] == 1 && request["runId"].as_str() == summary.run_id.as_deref()
        }) else {
            continue;
        };
        // New-format attempt files are provisional until SQLite admits the
        // turn. A rejected or interrupted publish must not create a Run on
        // restart. Legacy requests still use their original recovery path.
        if recorded.is_none() && request["requiresPlanningStarted"] == true {
            // A revision's claim is a progress event, not a terminal graph
            // projection. Never promote its provisional files on their own.
            let Some((sequence, run)) = request["editSequence"].as_i64().zip(summary.run_id.as_deref()) else {
                continue;
            };
            if !primary.store.contains_run(run)? || !primary.store.load(run)?
                .planner_edit_claimed(sequence, &summary.planning_id)
            {
                continue;
            }
        }
        if recorded
            .as_deref()
            .is_some_and(|id| Some(id) != summary.run_id.as_deref())
        {
            continue;
        }
        let interrupted = summary.status.as_deref() == Some("running");
        if interrupted {
            // The graph commit may have reached SQLite just before shutdown,
            // while the terminal sidecar rename had not happened yet.
            if let Some(id) = recorded.as_deref() {
                if let Some(committed) = primary.store.terminal_planning_summary(id, &summary.planning_id)? {
                    project_committed_planning_summary(&directory, &committed);
                    continue;
                }
            }
            summary.status = Some("failed".into());
            if let Some(review) = &mut summary.acceptance {
                review.status = AcceptanceStatus::Unverified;
            }
            summary.error = Some(
                if request["backgroundReview"].as_bool() == Some(true) {
                    BACKEND_STOPPED_REVIEW_ERROR
                } else {
                    BACKEND_STOPPED_PLANNING_ERROR
                }
                .into(),
            );
            // Recover metrics only for an attempt interrupted before its terminal summary.
            if let Ok(config) = argument::<Config>(&request, "config") {
                summary.roles.clear();
                summary.model_duration = 0.0;
                for (role, pi_role) in [("planner", PiRole::Planner), ("merger", PiRole::Merger)] {
                    if let Ok(log) = fs::read_to_string(directory.join(format!("{role}.jsonl"))) {
                        let model = PiModelConfig::resolve(pi_role, &config);
                        let metrics = parse_planning_role_metrics(&model.model, &log);
                        summary.model_duration += metrics.duration_seconds;
                        summary.roles.insert(role.into(), metrics);
                    }
                }
                summary.total_planning_duration = summary.model_duration;
            }
            write_planning_summary(&directory, &summary)?;
        }
        let unrecorded = recorded.is_none();
        let run_id = summary
            .run_id
            .clone()
            .ok_or("Missing Planner Run identity")?;
        // A failed revision must not replace its existing compiled graph, but
        // its durable Planner output stays part of the conversation: record the
        // aborted turn once so a reload can replay it. Successful attempts are
        // already identified by their GraphRevised/review events (`recorded`).
        if !request["revisionRunId"].is_null() && request["continuationInitial"] != true {
            if unrecorded
                && is_valid_planning_id(&run_id)
                && !primary.store.run_was_deleted(&run_id)?
                && primary.store.contains_run(&run_id)?
            {
                let mut recovered = primary.open_run(&run_id)?;
                // A crash can leave Planner writes in a borrowed node slot.
                // Keep those bytes/history, snapshot them before any later jobs,
                // and pause rather than silently scheduling stale inputs on error.
                if interrupted {
                    if let Some(id) = &summary.workspace_execution_id {
                        if let Err(error) = capture_planner_turn_workspaces(
                            &mut recovered,
                            &summary.planning_id,
                            Some(id),
                        ) {
                            recovered.pause(true)?;
                            summary.error = Some(format!(
                                "{}; workspace recovery failed: {error}",
                                summary.error.as_deref().unwrap_or("Planner interrupted")
                            ));
                            write_planning_summary(&directory, &summary)?;
                        }
                    }
                }
                // A review that reached this point never recorded its start
                // (an interrupted one is recovered through its live candidate by
                // `open_run`), so record the terminal history turn the same way
                // as any other aborted revision: the conversation replay keeps
                // the durable output without touching the graph or phase.
                recovered.emit(EventKind::PlannerTurnAborted { planning: summary })?;
                if primary.state.run_id == run_id {
                    primary.replace_state(recovered.into_snapshot())?;
                    primary.touch();
                }
            }
            continue;
        }
        if !is_valid_planning_id(&run_id) || primary.store.run_was_deleted(&run_id)? {
            continue;
        }
        let exists = primary.store.contains_run(&run_id)?;
        let mut recovered = primary.open_run(if exists { &run_id } else { "" })?;
        if !exists {
            let (Ok(goal), Ok(config)) = (
                argument::<String>(&request, "goal"),
                argument::<Config>(&request, "config"),
            ) else {
                continue;
            };
            recovered.unbound_state_mut()?.run_id = run_id.clone();
            recovered.emit(EventKind::PlanningStarted {
                goal,
                config,
                planning: summary.clone(),
                plan_type: fs::read(directory.join("route.json"))
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Route>(&bytes).ok())
                    .map(|route| route.plan_type),
            })?;
        }
        if recovered.state.planning_id.as_ref() == Some(&summary.planning_id)
            && matches!(
                recovered.state.phase.as_str(),
                "planning" | "planning_failed"
            )
        {
            if recovered.state.phase != "planning_failed"
                || recovered.state.planning.as_ref() != Some(&summary)
            {
                recovered.emit(EventKind::PlanningFailed { planning: summary })?;
            }
            if primary.state.run_id == run_id {
                primary.replace_state(recovered.into_snapshot())?;
                primary.touch();
            }
        }
    }
    Ok(())
}

pub(super) fn is_valid_planning_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 128 {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && !id.starts_with('.')
        && id != ".."
}

pub(super) fn get_planning(planning_id: String, service: &Arc<Service>) -> ApiResult<PlanningSummary> {
    let root = service_data_root(service)?;
    let summary = planning_sidecar(&root, &planning_id)?;
    visible_planning(&root, summary)
}

fn planning_sidecar(root: &std::path::Path, planning_id: &str) -> ApiResult<PlanningSummary> {
    if !is_valid_planning_id(planning_id) {
        return Err(ApiError::invalid(format!("Invalid planning ID: {planning_id}")));
    }
    let planning_dir = root.join("planning");
    let summary_path = crate::path_safety::real_child_path(
        &planning_dir,
        &planning_dir.join(planning_id).join("summary.json"),
        true,
    )?
    .ok_or_else(|| ApiError::missing(format!("Planning summary not found: {planning_id}")))?;
    let content = fs::read_to_string(&summary_path).map_err(ApiError::internal)?;
    let summary = read_planning_summary(content.as_bytes())?;
    if summary.planning_id != planning_id {
        return Err("Planner summary belongs to another attempt".into());
    }
    Ok(summary)
}

fn visible_planning(root: &std::path::Path, summary: PlanningSummary) -> ApiResult<PlanningSummary> {
    let planning_id = &summary.planning_id;
    if let Some(run_id) = summary.run_id.as_deref() {
        let reader = history_reader(root).map_err(ApiError::internal)?;
        if reader.run_was_deleted(run_id).map_err(ApiError::internal)? {
            return Err(ApiError::missing(format!("Planning summary not found: {planning_id}")));
        }
        if summary.status.as_deref() == Some("running") {
            if let Some(committed) = reader.terminal_planning_summary(run_id, planning_id).map_err(ApiError::internal)? {
                return Ok(committed);
            }
        }
    }
    Ok(summary)
}

// Planning traces are loaded only when opened in the UI. Keep raw model output
// out of bootstrap/list/poll responses and cap each UTF-8-safe page.
#[cfg(test)]
pub(super) fn get_planning_output(
    planning_id: String,
    role: String,
    offset: u64,
    tail: bool,
    before: Option<u64>,
    limit: Option<u64>,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    get_planning_output_with_options(
        planning_id,
        role,
        offset,
        tail,
        before,
        limit,
        None,
        None,
        service,
    )
}

/// Trim only an incomplete trailing multi-byte UTF-8 sequence at a chunk cut,
/// leaving any interior invalid bytes intact for lossy decoding.
pub(super) fn trim_incomplete_utf8_tail(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => {
            let tail_start = bytes.len().saturating_sub(3);
            for i in (tail_start..bytes.len()).rev() {
                if (bytes[i] & 0xc0) != 0x80 {
                    if let Err(err) = std::str::from_utf8(&bytes[i..]) {
                        if err.error_len().is_none() {
                            return i;
                        }
                    }
                    break;
                }
            }
            bytes.len()
        }
    }
}

pub(super) fn get_planning_output_with_options(
    planning_id: String,
    role: String,
    offset: u64,
    tail: bool,
    before: Option<u64>,
    limit: Option<u64>,
    requested_projection: Option<crate::compact_transcript::TranscriptProjection>,
    ranges_body: Option<&serde_json::Value>,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    if !is_valid_planning_id(&planning_id) {
        return Err("Invalid planning ID".into());
    }
    let summary = get_planning(planning_id.clone(), service)?;
    if role != "planner" {
        return Err("Invalid planning role".into());
    }
    let root = service_data_root(service)?.join("planning");
    let root = root
        .canonicalize()
        .map_err(|_| ApiError::missing("Planning output not found"))?;
    let directory = crate::path_safety::real_child_path(&root, &root.join(&planning_id), false)?
        .ok_or_else(|| ApiError::missing("Planning output not found"))?;
    let running = summary.status.as_deref() == Some("running");
    let settled = !running;
    let projection = match requested_projection {
        Some(crate::compact_transcript::TranscriptProjection::CardShell) if running => None,
        other => other,
    };
    let summary_only =
        projection == Some(crate::compact_transcript::TranscriptProjection::Summary);
    let file_path =
        crate::path_safety::real_child_path(&root, &directory.join(format!("{role}.jsonl")), true)?;
    if file_path.is_none() && running && offset == 0 {
        return Ok(
            serde_json::to_value(crate::api_contract::PlanningOutputPage {
                planning_id,
                role,
                content: String::new(),
                start_offset: 0,
                next_offset: 0,
                total_bytes: 0,
                complete: true,
                running: true,
                summary_only: summary_only.then_some(true),
                projection: projection.map(|p| p.as_str().to_string()),
            })
            .map_err(ApiError::internal)?,
        );
    }
    let file_path = file_path.ok_or_else(|| ApiError::missing("Planning output not found"))?;
    let mut file = fs::File::open(file_path).map_err(ApiError::internal)?;
    let total_bytes = file.metadata().map_err(ApiError::internal)?.len();

    if let Some(body) = ranges_body {
        if let Some(ranges) = transcript::parse_hydrate_ranges(body, total_bytes as usize)? {
            let mut content = String::new();
            let mut min_start = total_bytes as usize;
            let mut max_end = 0usize;
            for (range_start, range_end) in ranges {
                min_start = min_start.min(range_start);
                max_end = max_end.max(range_end);
                file.seek(SeekFrom::Start(range_start as u64))
                    .map_err(ApiError::internal)?;
                let mut raw_bytes = Vec::new();
                (&mut file)
                    .take((range_end - range_start) as u64)
                    .read_to_end(&mut raw_bytes)
                    .map_err(ApiError::internal)?;
                let leading = raw_bytes
                    .iter()
                    .take_while(|byte| (**byte & 0xc0) == 0x80)
                    .count();
                let aligned_start = range_start + leading;
                let valid = &raw_bytes[leading..];
                let length = match std::str::from_utf8(valid) {
                    Ok(_) => valid.len(),
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    Err(_) => return Err("Invalid planning output UTF-8 offset".into()),
                };
                let slice = std::str::from_utf8(&valid[..length]).map_err(ApiError::internal)?;
                content.push_str(&crate::compact_transcript::hydrate_raw_slice(
                    slice,
                    aligned_start,
                ));
            }
            if min_start > max_end {
                min_start = 0;
            }
            return serde_json::to_value(crate::api_contract::PlanningOutputPage {
                planning_id,
                role,
                content,
                start_offset: min_start as u64,
                next_offset: max_end as u64,
                total_bytes,
                complete: true,
                running,
                summary_only: None,
                projection: Some("hydrated".into()),
            })
            .map_err(ApiError::internal);
        }
    }

    // Larger bounded backward pages reduce scrollback round trips. Live forward
    // reads retain the existing 256 KiB ceiling and byte-cursor contract.
    let max_limit = if tail {
        if projection.is_some() { 2 * 1024 * 1024 } else { 1024 * 1024 }
    } else {
        256 * 1024
    };
    let limit = limit
        .unwrap_or(256 * 1024)
        .clamp(4, max_limit);
    if offset > total_bytes {
        return Err("Invalid planning output offset".into());
    }
    if tail {
        let end = before.unwrap_or(total_bytes).min(total_bytes);
        if end == 0 {
            return serde_json::to_value(crate::api_contract::PlanningOutputPage {
                planning_id, role, content: String::new(), start_offset: 0, next_offset: 0,
                total_bytes, complete: total_bytes == 0, running,
                summary_only: summary_only.then_some(true),
                projection: projection.map(|p| p.as_str().to_string()),
            }).map_err(ApiError::internal);
        }
        if let Some(proj) = projection {
            let compact_limit = (limit as usize).clamp(4, 2 * 1024 * 1024);
            let mut aligned_end: Option<u64> = None;
            let (content, start_offset) =
                crate::compact_transcript::compact_tail_pages_with_options(
                    end as usize,
                    compact_limit,
                    proj,
                    settled,
                    |cursor, raw_limit| {
                        let s = cursor.saturating_sub(raw_limit) as u64;
                        file.seek(SeekFrom::Start(s)).map_err(ApiError::internal)?;
                        let mut raw_bytes = Vec::new();
                        (&mut file)
                            .take((cursor as u64).saturating_sub(s))
                            .read_to_end(&mut raw_bytes)
                            .map_err(ApiError::internal)?;
                        let leading = raw_bytes
                            .iter()
                            .take_while(|byte| (**byte & 0xc0) == 0x80)
                            .count();
                        let aligned_start = s as usize + leading;
                        let valid = &raw_bytes[leading..];
                        // Trim only an incomplete trailing multi-byte UTF-8
                        // sequence at the chunk cut; decode interior invalid
                        // bytes lossily so one bad byte never bricks the log.
                        let end_trim = trim_incomplete_utf8_tail(valid);
                        if aligned_end.is_none() {
                            aligned_end = Some((aligned_start + end_trim) as u64);
                        }
                        let text = String::from_utf8_lossy(&valid[..end_trim]).into_owned();
                        Ok((aligned_start, text))
                    },
                )?;
            let next_offset = aligned_end.unwrap_or(end);
            let total_bytes = total_bytes
                .max(file.metadata().map(|meta| meta.len()).unwrap_or(0))
                .max(next_offset);
            return serde_json::to_value(crate::api_contract::PlanningOutputPage {
                planning_id,
                role,
                content,
                start_offset: start_offset as u64,
                next_offset,
                total_bytes,
                complete: next_offset >= total_bytes,
                running,
                summary_only: summary_only.then_some(true),
                projection: Some(proj.as_str().to_string()),
            })
            .map_err(ApiError::internal);
        }
        let candidate = end.saturating_sub(limit);
        // Include the line containing the candidate when it is cheap to do so.
        // JSONL consumers can then prepend an older page without losing a
        // message split at the window boundary.
        let window_start = candidate.saturating_sub(256 * 1024);
        file.seek(SeekFrom::Start(window_start))
            .map_err(ApiError::internal)?;
        let mut window = Vec::new();
        (&mut file)
            .take(candidate.saturating_sub(window_start))
            .read_to_end(&mut window)
            .map_err(ApiError::internal)?;
        let valid_start = window
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map(|index| index + 1)
            .unwrap_or(0);
        let start = window_start + valid_start as u64;
        file.seek(SeekFrom::Start(start))
            .map_err(ApiError::internal)?;
        let mut bytes = Vec::new();
        (&mut file)
            .take(end.saturating_sub(start))
            .read_to_end(&mut bytes)
            .map_err(ApiError::internal)?;
        // A single JSONL record can exceed the look-behind budget. In that
        // case start may be in a Unicode code point; move to its next boundary
        // without scanning or loading the entire file.
        let leading = bytes
            .iter()
            .take_while(|byte| (**byte & 0xc0) == 0x80)
            .count();
        let start = start + leading as u64;
        let bytes = &bytes[leading..];
        let length = match std::str::from_utf8(bytes) {
            Ok(_) => bytes.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => return Err("Invalid planning output UTF-8 offset".into()),
        };
        let content = std::str::from_utf8(&bytes[..length]).map_err(ApiError::internal)?;
        let next_offset = start + length as u64;
        // The planner writer appends to this file concurrently. A size sampled
        // before the reads may already be stale; re-sample so totalBytes covers
        // what this page actually observed.
        let total_bytes = total_bytes.max(file.metadata().map(|meta| meta.len()).unwrap_or(0));
        return serde_json::to_value(crate::api_contract::PlanningOutputPage {
            planning_id, role, content: content.into(), start_offset: start, next_offset,
            total_bytes, complete: next_offset >= total_bytes, running,
            summary_only: None,
            projection: None,
        }).map_err(ApiError::internal);
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(ApiError::internal)?;
    let mut bytes = Vec::new();
    let forward_limit = if projection.is_some() { 4 * 1024 * 1024 } else { limit };
    (&mut file)
        .take(forward_limit)
        .read_to_end(&mut bytes)
        .map_err(ApiError::internal)?;
    let length = match std::str::from_utf8(&bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => return Err("Invalid planning output UTF-8 offset".into()),
    };
    let content = std::str::from_utf8(&bytes[..length]).map_err(ApiError::internal)?;
    if let Some(proj) = projection {
        let raw_next = offset + length as u64;
        let current_total = total_bytes
            .max(file.metadata().map(|meta| meta.len()).unwrap_or(0))
            .max(raw_next);
        let reached_eof = raw_next >= current_total;
        let (compacted, next_offset) = if !reached_eof
            && !content.contains('\n')
            && content.trim_start().starts_with('{')
        {
            // A single JSONL line exceeded the 4 MiB forward ceiling.
            // Advance to its terminating newline so the next poll does not
            // start mid-line and emit the trailing base64/JSON tail as text.
            let mut skip_cursor = raw_next;
            let mut scanned = length;
            let mut buf = vec![0u8; crate::compact_transcript::COMPACT_RAW_CHUNK_BYTES];
            while skip_cursor < current_total
                && scanned < crate::compact_transcript::MAX_COMPACT_RAW_SCAN_BYTES
            {
                let step = crate::compact_transcript::COMPACT_RAW_CHUNK_BYTES
                    .min((current_total - skip_cursor) as usize);
                file.seek(SeekFrom::Start(skip_cursor))
                    .map_err(ApiError::internal)?;
                let mut read_len = 0usize;
                while read_len < step {
                    let n = file
                        .read(&mut buf[read_len..step])
                        .map_err(ApiError::internal)?;
                    if n == 0 {
                        break;
                    }
                    read_len += n;
                }
                if read_len == 0 {
                    break;
                }
                if let Some(nl) = buf[..read_len].iter().position(|&b| b == b'\n') {
                    skip_cursor += (nl + 1) as u64;
                    break;
                }
                // Keep skip_cursor aligned to a UTF-8 character boundary when
                // continuing or stopping at the scan ceiling.
                let valid_len = match std::str::from_utf8(&buf[..read_len]) {
                    Ok(_) => read_len,
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    Err(_) => read_len,
                };
                if valid_len == 0 {
                    break;
                }
                scanned = scanned.saturating_add(valid_len);
                skip_cursor += valid_len as u64;
            }
            (String::new(), skip_cursor)
        } else {
            let (compacted, consumed) =
                crate::compact_transcript::compact_forward_chunk_with_options(
                    content,
                    offset as usize,
                    reached_eof,
                    proj,
                    settled,
                );
            (compacted, offset + consumed as u64)
        };
        return serde_json::to_value(crate::api_contract::PlanningOutputPage {
            planning_id,
            role,
            content: compacted,
            start_offset: offset,
            next_offset,
            total_bytes: current_total,
            complete: next_offset >= current_total,
            running,
            summary_only: summary_only.then_some(true),
            projection: Some(proj.as_str().to_string()),
        })
        .map_err(ApiError::internal);
    }
    let next_offset = offset + length as u64;
    // Same concurrent-append hazard as the tail path: the size was sampled
    // before the read, so a page that observed bytes appended in between would
    // report nextOffset beyond totalBytes and the frontend would reject it as
    // an invalid transcript byte range. Re-sample, and keep the reported total
    // at or above the observed cursor by construction.
    let total_bytes = total_bytes
        .max(file.metadata().map(|meta| meta.len()).unwrap_or(0))
        .max(next_offset);
    serde_json::to_value(crate::api_contract::PlanningOutputPage {
        planning_id, role, content: content.into(), start_offset: offset, next_offset,
        total_bytes, complete: next_offset >= total_bytes, running,
        summary_only: None,
        projection: None,
    }).map_err(ApiError::internal)
}

// Discovery polls never walk the history directory. Copy identities under the
// turn lock, then verify the persisted summary, deletion and terminal state
// outside that lock. A turn may settle or be deleted between those two reads.
pub(super) fn active_plannings(
    service: &Arc<Service>,
    repository: Option<String>,
) -> ApiResult<Vec<PlanningSummary>> {
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let mut summaries = Vec::new();
    for (run, id) in active_planning_ids(&root)? {
        // Match directory discovery: a missing or damaged summary only
        // excludes its own turn. Still propagate database lookup failures.
        let Ok(summary) = planning_sidecar(&root, &id) else { continue };
        if summary.status.as_deref() == Some("running")
            && summary.run_id.as_deref() == Some(&run)
            && repository.as_deref().is_none_or(|filter| {
                !filter.trim().is_empty() && summary.repository.as_deref()
                    .is_some_and(|saved| same_repository_binding(saved, filter.trim()))
            })
        {
            match visible_planning(&root, summary) {
                Ok(summary) if summary.status.as_deref() == Some("running") => summaries.push(summary),
                Ok(_) => {}
                Err(error) if error.code == ErrorCode::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    sort_plannings(&mut summaries);
    Ok(summaries)
}

fn sort_plannings(summaries: &mut [PlanningSummary]) {
    summaries.sort_by(|a, b| {
        b.created_at.cmp(&a.created_at).then_with(|| b.planning_id.cmp(&a.planning_id))
    });
}

pub(super) fn list_plannings(
    service: &Arc<Service>,
    repository_filter: Option<String>,
) -> Result<Vec<PlanningSummary>, String> {
    let root = service_data_root(service)?;
    let planning_dir = root.join("planning");
    if !planning_dir.exists() {
        return Ok(Vec::new());
    }
    let filter = repository_filter.as_deref().map(str::trim);
    if filter == Some("") {
        return Ok(Vec::new());
    }
    let mut summaries = Vec::new();
    if let Ok(entries) = fs::read_dir(&planning_dir) {
        for entry in entries.flatten() {
            // Never follow linked history directories or leaf files.
            if let Ok(Some(summary_path)) = crate::path_safety::real_child_path(
                &planning_dir,
                &entry.path().join("summary.json"),
                true,
            ) {
                if let Ok(content) = fs::read_to_string(&summary_path) {
                    if let Ok(summary) = read_planning_summary(content.as_bytes()) {
                        if entry.file_name().to_str() != Some(summary.planning_id.as_str()) {
                            continue;
                        }

                        // Filter by repository if requested (fail closed)
                        if let Some(filter) = filter {
                            if !summary
                                .repository
                                .as_deref()
                                .is_some_and(|repo| same_repository_binding(repo, filter))
                            {
                                continue; // Reject unrelated or unattributed history.
                            }
                        }
                        summaries.push(summary);
                    }
                }
            }
        }
    }
    // Deferred online deletion can leave planning files on disk until the
    // background cleanup worker finishes. Filter against tombstones after
    // scanning so a concurrently committed deletion never reappears.
    if !summaries.is_empty() {
        let reader = history_reader(&root)?;
        let mut deleted_cache = std::collections::HashMap::<String, bool>::new();
        let mut visible = Vec::with_capacity(summaries.len());
        for summary in summaries {
            let deleted = if let Some(run_id) = summary.run_id.as_deref() {
                if let Some(&was_deleted) = deleted_cache.get(run_id) {
                    was_deleted
                } else {
                    let was_deleted = reader.run_was_deleted(run_id)?;
                    deleted_cache.insert(run_id.to_owned(), was_deleted);
                    was_deleted
                }
            } else {
                false
            };
            if !deleted {
                visible.push(summary);
            }
        }
        summaries = visible;
    }
    sort_plannings(&mut summaries);
    Ok(summaries)
}
