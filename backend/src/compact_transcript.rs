//! Transcript projections and on-demand card hydration.
//!
//! Supports two compact projections over append-only Pi JSONL logs:
//! - `Summary` (`summaryOnly=true`, collapsed cards): strips tool return payloads,
//!   thinking prose, large tool arguments, and streaming updates while retaining
//!   assistant text, user turns (with exact original byte offsets), error
//!   diagnostics, lifecycle markers, minimal tool metadata, and exact raw byte
//!   ranges (`piNRawRange`) for targeted on-demand hydration.
//! - `CardShell` (`projection="cards"`, expanded settled cards): strips streaming
//!   noise (cumulative tool progress, `thinking_delta`, `toolcall_delta`,
//!   `message_update.partial`, and streaming deltas subsumed by `message_end`),
//!   keeps small cards (`<= CARD_SHELL_INLINE_BYTES`) inline, and projects large
//!   tool/thinking bodies as lightweight shells with header flags and exact
//!   `piNRawRange` spans for single-card hydration.
//! - `hydrate_raw_slice`: materializes selected raw byte ranges on demand with
//!   server-side 100 KiB display truncation matching the frontend preview cap.

use crate::file_changes::operations::{
    compact_file_changes, INCOMPLETE as FILE_COVERAGE_INCOMPLETE, MUTATION_APPLIED,
};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_COMPACT_ARG_CHARS: usize = 200;
const FINAL_RESPONSE_MARKER: &str = "── Final response ──";
pub const MAX_COMPACT_RAW_SCAN_BYTES: usize = 64 * 1024 * 1024;
pub const COMPACT_RAW_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_SPLIT_LINE_CARRY_BYTES: usize = 4 * 1024 * 1024;
/// Matches `TOOL_OUTPUT_PREVIEW_BYTES` in `src/services/toolOutput.ts`.
pub const DISPLAY_TOOL_PREVIEW_BYTES: usize = 100 * 1024;
/// Small cards stay inline in `CardShell` mode so expanding them requires zero
/// round trips; larger payloads hydrate on demand via `piNRawRange`.
pub const CARD_SHELL_INLINE_BYTES: usize = 1536;
const DISPLAY_ELLIPSIS: &str = "\n...";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TranscriptProjection {
    Summary,
    CardShell,
}

impl TranscriptProjection {
    pub fn as_str(self) -> &'static str {
        match self {
            TranscriptProjection::Summary => "summary",
            TranscriptProjection::CardShell => "cards",
        }
    }
}

/// Some providers encode reasoning in ordinary text deltas. Keep search and
/// first-visible-text timing aligned with `src/services/thinkingTranscript.ts`.
#[derive(Default)]
pub(crate) struct InlineText {
    thinking: bool,
    code: Option<CodeDelimiter>,
    run: Option<(u8, usize)>,
    line_has_text: bool,
    indent: usize,
    pending_tag: &'static str,
    closing_fence: bool,
    escaped: bool,
}

struct CodeDelimiter {
    marker: u8,
    len: usize,
    fence: bool,
    indented: bool,
    info: bool,
}

impl InlineText {
    // A span closes with exactly as many backticks as it opened with. Fences
    // close on their own line and can be longer. Runs may span wire frames.
    fn advance_code(&mut self, byte: u8) {
        if let Some((marker, len)) = self.run.take() {
            if marker == byte {
                self.run = Some((marker, len + 1));
                return;
            }
            if let Some(open) = &mut self.code {
                if open.marker == marker {
                    // A backtick in the info string makes this a span instead.
                    if open.info {
                        open.fence = false;
                    }
                    if open.fence {
                        self.closing_fence = !self.line_has_text
                            && (open.indented || self.indent <= 3)
                            && len >= open.len;
                    } else if len == open.len {
                        self.code = None;
                    }
                }
            } else {
                let fence = !self.line_has_text && len >= 3;
                if fence || marker == b'`' {
                    self.code = Some(CodeDelimiter {
                        marker, len, fence,
                        indented: self.indent > 3,
                        info: fence && marker == b'`',
                    });
                }
            }
            self.line_has_text = true;
        }
        match byte {
            b'\n' | b'\r' => {
                if self.closing_fence {
                    self.code = None;
                } else if let Some(open) = &mut self.code {
                    open.info = false;
                }
                self.closing_fence = false;
                self.line_has_text = false;
                self.indent = 0;
            }
            b' ' | b'\t' => {
                if !self.line_has_text {
                    self.indent += if byte == b' ' { 1 } else { 4 };
                }
            }
            _ => {
                if byte != b'<' {
                    self.closing_fence = false;
                }
                if matches!(byte, b'`' | b'~') && !self.escaped {
                    self.run = Some((byte, 1));
                } else {
                    self.line_has_text = true;
                }
            }
        }
        self.escaped = self.code.is_none() && byte == b'\\' && !self.escaped;
    }

    /// Missing text permits a streamed fallback. A reasoning-only body is
    /// authoritative too, but projects to an empty visible reply.
    pub(crate) fn visible_message(message: &Value) -> Option<String> {
        let mut text = String::new();
        for part in message.get("content")?.as_array()? {
            if part["type"] == "text" {
                text.push_str(part["text"].as_str().unwrap_or_default());
            }
        }
        (!text.trim().is_empty()).then(|| Self::visible_text(text))
    }

    pub(crate) fn visible_text(text: String) -> String {
        if !text.contains("<think>") && !text.contains("<thought>") {
            return text;
        }
        let mut out = String::with_capacity(text.len());
        let mut state = Self::default();
        state.append_visible(&text, &mut out);
        out.push_str(state.pending_visible());
        out
    }

    pub(crate) fn append_visible(&mut self, delta: &str, out: &mut String) {
        self.visit(delta, |part, thinking| {
            if !thinking {
                out.push_str(part);
            }
        });
    }

    /// At a message boundary a partial tag prefix was literal text.
    pub(crate) fn pending_visible(&self) -> &'static str {
        if self.thinking { "" } else { self.pending_tag }
    }

    pub(crate) fn visit(&mut self, text: &str, mut visit: impl FnMut(&str, bool)) {
        let joined;
        let text = if self.pending_tag.is_empty() {
            text
        } else {
            joined = [std::mem::take(&mut self.pending_tag), text].concat();
            &joined
        };
        let mut start = 0;
        let mut at = 0;
        while at < text.len() {
            let byte = text.as_bytes()[at];
            self.advance_code(byte);
            if byte == b'<' {
                if self.code.is_none() || (self.thinking && self.closing_fence) {
                    let tags = if self.thinking { ["</think>", "</thought>"] } else { ["<think>", "<thought>"] };
                    let rest = &text[at..];
                    if let Some(tag) = tags.into_iter().find(|tag| rest.starts_with(tag)) {
                        visit(&text[start..at], self.thinking);
                        self.thinking = !self.thinking;
                        self.code = None;
                        self.closing_fence = false;
                        self.line_has_text = false;
                        self.indent = 0;
                        at += tag.len();
                        start = at;
                        continue;
                    }
                    if let Some(tag) = tags.into_iter().find(|tag| tag.starts_with(rest)) {
                        self.pending_tag = &tag[..rest.len()];
                        visit(&text[start..at], self.thinking);
                        return;
                    }
                }
                self.closing_fence = false;
            }
            at += 1;
        }
        if start < text.len() {
            visit(&text[start..], self.thinking);
        }
    }
}

fn floor_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

pub fn truncate_display_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let keep = max_bytes.saturating_sub(DISPLAY_ELLIPSIS.len());
    let cut = floor_char_boundary(text, keep);
    let mut out = String::with_capacity(cut + DISPLAY_ELLIPSIS.len());
    out.push_str(&text[..cut]);
    out.push_str(DISPLAY_ELLIPSIS);
    (out, true)
}

fn truncate_json_strings(value: &Value, max_bytes: usize) -> (Value, bool) {
    match value {
        Value::String(s) => {
            if s.len() <= max_bytes {
                (Value::String(s.clone()), false)
            } else {
                let (preview, truncated) = truncate_display_utf8(s, max_bytes);
                (Value::String(preview), truncated)
            }
        }
        Value::Array(items) => {
            let mut truncated = false;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let (next, item_truncated) = truncate_json_strings(item, max_bytes);
                truncated |= item_truncated;
                out.push(next);
            }
            (Value::Array(out), truncated)
        }
        Value::Object(map) => {
            let mut truncated = false;
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let (next, v_truncated) = truncate_json_strings(v, max_bytes);
                truncated |= v_truncated;
                out.insert(k.clone(), next);
            }
            (Value::Object(out), truncated)
        }
        other => (other.clone(), false),
    }
}

fn truncate_result_content(content: &Value, max_bytes: usize) -> Value {
    match content {
        Value::String(s) => {
            let (preview, _) = truncate_display_utf8(s, max_bytes);
            Value::String(preview)
        }
        Value::Array(parts) => {
            let mut remaining = max_bytes + 1;
            let mut out = Vec::new();
            for part in parts {
                let Some(obj) = part.as_object() else {
                    continue;
                };
                if obj.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                let text = obj.get("text").and_then(Value::as_str).unwrap_or("");
                if !out.is_empty() {
                    remaining = remaining.saturating_sub(1);
                }
                if remaining == 0 {
                    break;
                }
                if text.len() <= remaining {
                    out.push(json!({ "type": "text", "text": text }));
                    remaining = remaining.saturating_sub(text.len());
                } else {
                    let (preview, _) = truncate_display_utf8(text, remaining.min(max_bytes));
                    out.push(json!({ "type": "text", "text": preview }));
                    break;
                }
            }
            Value::Array(out)
        }
        other => other.clone(),
    }
}

fn extract_result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => {
            let mut out = String::new();
            for part in parts {
                let Some(obj) = part.as_object() else {
                    continue;
                };
                if obj.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                if let Some(text) = obj.get("text").and_then(Value::as_str) {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(text);
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_word_prefix(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut from = 0;
    while let Some(pos) = haystack[from..].find(needle) {
        let abs = from + pos;
        if abs == 0 || !is_word_byte(bytes[abs - 1]) {
            return true;
        }
        from = abs + 1;
    }
    false
}

/// Mirrors `ToolCallCard`'s warning heuristic so collapsed/shell headers match full cards.
fn detect_subcommand_warning(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    if text.contains("[pi-n:step_error") || contains_word_prefix(text, "AssertionError:") {
        return true;
    }
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(pos) = text[from..].find("not ok") {
        let abs = from + pos;
        if abs == 0 || !is_word_byte(bytes[abs - 1]) {
            let rest = &text[abs + "not ok".len()..];
            let trimmed = rest.trim_start_matches(|c: char| c == ' ' || c == '\t');
            if trimmed.len() < rest.len()
                && trimmed.as_bytes().first().is_some_and(u8::is_ascii_digit)
            {
                return true;
            }
        }
        from = abs + 1;
    }
    let mut cross_from = 0;
    while let Some(pos) = text[cross_from..].find('✖') {
        let abs = cross_from + pos + '✖'.len_utf8();
        let rest = &text[abs..];
        let trimmed = rest.trim_start_matches(|c: char| c == ' ' || c == '\t');
        if trimmed.len() < rest.len() && trimmed.chars().next().is_some_and(|c| c != '\n' && c != '\r') {
            return true;
        }
        cross_from = abs;
    }
    false
}

/// A pending MCP namespace can fail before Pi dispatches a tool. Model calls
/// also have no execution events. Preserve bounded diagnostics for those rows,
/// never their arguments, in live and compact display projections.
pub(crate) fn codemode_summary(details: &Value) -> Option<Value> {
    codemode_call_summary(details, None)
}

// Both the wire and saved job carry the same native calls. Only display
// events may be re-compacted from a piNCalls summary.
pub(crate) fn background_script_summary(details: &Value, parent: &str) -> Option<Value> {
    details["calls"].as_array()?;
    codemode_call_summary(details, Some(parent))
}

fn codemode_call_summary(details: &Value, background_parent: Option<&str>) -> Option<Value> {
    let has_child_events = background_parent.is_none();
    let raw = details["calls"].as_array();
    let counts = &details["piNCalls"];
    let (total, failed, records) = if let Some(calls) = raw {
        let failed = calls
            .iter()
            .filter(|call| matches!(call["status"].as_str(), Some("error" | "cancelled")))
            .count();
        (calls.len() as u64, failed as u64, Some(calls))
    } else {
        let total = counts["total"].as_u64()?;
        let failed = counts["failed"].as_u64()?;
        if failed > total {
            return None;
        }
        (total, failed, counts["issues"].as_array())
    };
    let mut summary = json!({ "total": total, "failed": failed });
    let mut issues = Vec::new();
    let mut remaining = DISPLAY_TOOL_PREVIEW_BYTES;
    // A quiet stop skips result middleware. Never publish its child errors.
    let include_errors = has_child_events || details["backgroundStatus"] != "stopped";
    // Keep only an exact direct-child ordinal, never a provider or model ID.
    // Use it for failures as well as successes to join the launch snapshot.
    let child_ordinal = |call: &Value| -> Option<u64> {
        let number = if raw.is_some() {
            let suffix = call["id"]
                .as_str()?
                .strip_prefix(background_parent?)?
                .strip_prefix('/')?;
            if !suffix.bytes().all(|b| b.is_ascii_digit()) || suffix.starts_with('0') {
                return None;
            }
            suffix.parse().ok()?
        } else {
            call["ordinal"].as_u64()?
        };
        (number > 0).then_some(number)
    };
    for (index, call) in records.into_iter().flatten().enumerate() {
        if issues.len() >= 256 || issues.len() as u64 >= failed {
            break;
        }
        let (Some(name), Some(status @ ("error" | "cancelled"))) =
            (call["name"].as_str(), call["status"].as_str())
        else {
            continue;
        };
        // Pi assigns a real child ID only after executeTool returns. Multiple
        // connection failures can therefore share the same "<parent>/?" ID.
        if has_child_events && call["id"].as_str().is_some_and(|id| !id.ends_with("/?") && !name.starts_with("models.")) {
            continue;
        }
        let ordinal = call["index"].as_u64().unwrap_or(index as u64);
        if ordinal >= total {
            continue;
        }
        let mut issue = json!({"index": ordinal, "name": truncate_inline(name, MAX_COMPACT_ARG_CHARS).0, "status": status});
        if let Some(number) = child_ordinal(call) {
            issue["ordinal"] = number.into();
        }
        if let Some(error) = call["error"].as_str().filter(|_| include_errors) {
            issue["error"] = truncate_inline(error, 500).0.into();
        }
        if let Some(ms) = call["durationMs"].as_f64().filter(|ms| *ms >= 0.0) {
            issue["durationMs"] = (ms.round() as u64).into();
        }
        let bytes = issue.to_string().len() + 1;
        if bytes > remaining {
            break;
        }
        remaining -= bytes;
        issues.push(issue);
    }
    if !issues.is_empty() {
        summary["issues"] = Value::Array(issues);
    }
    // Prioritize diagnostics, then models (which never emit child events).
    // A fork also lacks the tool executions after the launch snapshot.
    let mut slots = (total - failed).min(256);
    for field in ["models", "tools"] {
        if slots == 0 || (field == "tools" && raw.is_some() && has_child_events) {
            break;
        }
        let calls = raw.or_else(|| counts[field].as_array());
        let mut rows = Vec::new();
        for (index, call) in calls.into_iter().flatten().enumerate() {
            let Some(name) = call["name"].as_str() else {
                continue;
            };
            let model = matches!(name, "models.classify" | "models.generateImages");
            if model != (field == "models") || call["status"] != "ok" {
                continue;
            }
            let index = call["index"].as_u64().unwrap_or(index as u64);
            if index >= total {
                continue;
            }
            let mut row = json!({"index": index, "status": "ok"});
            if !model {
                let Some(ordinal) = child_ordinal(call) else {
                    continue;
                };
                row["ordinal"] = ordinal.into();
            }
            row["name"] = truncate_inline(name, MAX_COMPACT_ARG_CHARS).0.into();
            if let Some(ms) = call["durationMs"].as_f64().filter(|ms| *ms >= 0.0) {
                row["durationMs"] = (ms.round() as u64).into();
            }
            let bytes = row.to_string().len() + 1;
            if bytes > remaining {
                break;
            }
            remaining -= bytes;
            rows.push(row);
            slots -= 1;
            if slots == 0 {
                break;
            }
        }
        if !rows.is_empty() {
            summary[field] = Value::Array(rows);
        }
    }
    // The script's slots are direct calls only. The Pi recorder's deeper
    // paths must not consume a slot or change the script's verdict.
    let source = if background_parent.is_some() { details } else { counts };
    if let Some(rows) = source["descendants"].as_array() {
        let mut descendants = Vec::new();
        for call in rows.iter().take(256) {
            let (Some(path), Some(name), Some(status @ ("ok" | "error"))) =
                (call["path"].as_str(), call["name"].as_str(), call["status"].as_str())
            else {
                continue;
            };
            if path.len() > 1024 || !path.contains('/') || !path.split('/').all(|part| {
                !part.starts_with('0') && part.bytes().all(|c| c.is_ascii_digit()) && part.parse::<u32>().is_ok()
            }) {
                continue;
            }
            let mut row = json!({"path":path, "name":truncate_inline(name, MAX_COMPACT_ARG_CHARS).0, "status":status});
            if let Some(ms) = call["durationMs"].as_u64() {
                row["durationMs"] = ms.into();
            }
            let bytes = row.to_string().len() + 1;
            if bytes > remaining {
                break;
            }
            remaining -= bytes;
            descendants.push(row);
        }
        if !descendants.is_empty() {
            summary["descendants"] = Value::Array(descendants);
        }
    }
    Some(summary)
}

// Keep the same lifecycle in RPC output and saved Pi session entries. The
// receipt's log path is present even when the command has produced no output.
fn compact_result_details(
    tool: Option<&Value>,
    source: Option<&Value>,
    text: &str,
) -> (Map<String, Value>, bool) {
    let mut details = Map::new();
    if let Some(code) = source.and_then(|d| d["exitCode"].as_i64()) {
        details.insert("exitCode".into(), Value::Number(code.into()));
    }
    // Child arguments can contain sensitive data.
    if tool.and_then(Value::as_str) == Some("codemode") {
        if let Some(counts) = source.and_then(codemode_summary) {
            details.insert("piNCalls".into(), counts);
        }
        for key in ["piNOutputStart", "piNOutputEnd"] {
            if let Some(offset) = source.and_then(|d| d[key].as_u64()) {
                details.insert(key.into(), offset.into());
            }
        }
    }
    let mut receipt = false;
    if tool.and_then(Value::as_str) == Some("bash") {
        if let Some(status @ ("completed" | "failed" | "cancelled" | "timed_out")) =
            source.and_then(|d| d["bashStatus"].as_str())
        {
            details.insert("bashStatus".into(), status.into());
        }
    }
    if matches!(tool.and_then(Value::as_str), Some("bash" | "codemode")) {
        if let Some(status @ ("launched" | "completed" | "failed" | "stopped")) =
            source.and_then(|d| d["backgroundStatus"].as_str())
        {
            receipt = status == "launched";
            details.insert("backgroundStatus".into(), status.into());
        }
    }
    let reported = source.and_then(|d| d["truncation"]["truncated"].as_bool());
    if let Some(truncated) = reported {
        details.insert("truncation".into(), json!({ "truncated": truncated }));
    }
    let truncated = !receipt && reported.unwrap_or_else(|| {
        text.contains("[Showing lines")
            || text.contains("[Showing last ")
            || text.contains("[Output truncated")
            || (text.contains("Warning: truncated output (original token count: ")
                && text.contains("\nTotal output lines: "))
            || (text.contains("[Line 1 is ") && text.contains("Full output:"))
    });
    (details, truncated)
}

fn truncate_inline(value: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut prev_ws = false;
    let mut count = 0usize;
    for ch in value.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                if count >= max_chars {
                    out.push('…');
                    return (out, true);
                }
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
            continue;
        }
        prev_ws = false;
        if count >= max_chars {
            out.push('…');
            return (out, true);
        }
        out.push(ch);
        count += 1;
    }
    (out, false)
}

fn json_fits_budget(value: &Value, budget: usize) -> bool {
    fn walk(value: &Value, remaining: &mut usize) -> bool {
        match value {
            Value::Null => {
                if *remaining < 4 {
                    return false;
                }
                *remaining -= 4;
                true
            }
            Value::Bool(_) => {
                if *remaining < 5 {
                    return false;
                }
                *remaining -= 5;
                true
            }
            Value::Number(_) => {
                if *remaining < 8 {
                    return false;
                }
                *remaining -= 8;
                true
            }
            Value::String(s) => {
                let cost = s.len().saturating_add(2);
                if *remaining < cost {
                    return false;
                }
                *remaining -= cost;
                true
            }
            Value::Array(items) => {
                if *remaining < 2 {
                    return false;
                }
                *remaining -= 2;
                for item in items {
                    if !walk(item, remaining) {
                        return false;
                    }
                }
                true
            }
            Value::Object(map) => {
                if *remaining < 2 {
                    return false;
                }
                *remaining -= 2;
                for (k, v) in map {
                    let key_cost = k.len().saturating_add(4);
                    if *remaining < key_cost {
                        return false;
                    }
                    *remaining -= key_cost;
                    if !walk(v, remaining) {
                        return false;
                    }
                }
                true
            }
        }
    }
    let mut remaining = budget;
    walk(value, &mut remaining)
}

fn compact_args_for(args: Option<&Value>, projection: TranscriptProjection) -> (Value, bool) {
    let Some(args_val) = args else {
        return (Value::Object(Map::new()), false);
    };
    let Some(map) = args_val.as_object() else {
        return (Value::Object(Map::new()), false);
    };
    if projection == TranscriptProjection::CardShell
        && json_fits_budget(args_val, CARD_SHELL_INLINE_BYTES)
    {
        return (args_val.clone(), false);
    }

    let mut out = Map::new();
    let mut omitted = false;
    let mut kept_keys = 0usize;

    if let Some(background) = map.get("background").and_then(Value::as_bool) {
        kept_keys += 1;
        out.insert("background".into(), background.into());
    }
    if let Some(command) = map.get("command").and_then(Value::as_str) {
        kept_keys += 1;
        let (compact, cut) = truncate_inline(command, MAX_COMPACT_ARG_CHARS);
        omitted |= cut;
        if !compact.is_empty() {
            out.insert("command".into(), Value::String(compact));
        }
    }
    if let Some(path) = map.get("path").and_then(Value::as_str) {
        kept_keys += 1;
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            out.insert("path".into(), Value::String(trimmed.to_string()));
        }
    }
    if let Some(query) = map.get("query").and_then(Value::as_str) {
        kept_keys += 1;
        let (compact, cut) = truncate_inline(query, MAX_COMPACT_ARG_CHARS);
        omitted |= cut;
        if !compact.is_empty() {
            out.insert("query".into(), Value::String(compact));
        }
    }
    if let Some(objective) = map.get("objective").and_then(Value::as_str) {
        kept_keys += 1;
        let (compact, cut) = truncate_inline(objective, MAX_COMPACT_ARG_CHARS);
        omitted |= cut;
        if !compact.is_empty() {
            out.insert("objective".into(), Value::String(compact));
        }
    }
    if let Some(url) = map.get("url").and_then(Value::as_str) {
        kept_keys += 1;
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            let (compact, cut) = truncate_inline(trimmed, MAX_COMPACT_ARG_CHARS);
            omitted |= cut;
            out.insert("url".into(), Value::String(compact));
        }
    }
    if let Some(urls) = map.get("urls").and_then(Value::as_array) {
        kept_keys += 1;
        if urls.len() > 2 {
            omitted = true;
        }
        let mut kept = Vec::new();
        for u in urls.iter().filter_map(Value::as_str).take(2) {
            let (compact, cut) = truncate_inline(u, MAX_COMPACT_ARG_CHARS);
            omitted |= cut;
            if !compact.is_empty() {
                kept.push(Value::String(compact));
            }
        }
        if !kept.is_empty() {
            out.insert("urls".into(), Value::Array(kept));
        }
    }
    if let Some(plan_type) = map.get("plan_type").and_then(Value::as_str) {
        kept_keys += 1;
        out.insert("plan_type".into(), Value::String(plan_type.to_string()));
    }
    if map.len() > kept_keys {
        omitted = true;
    }
    (Value::Object(out), omitted)
}

fn compact_tool_call_block(
    block: &Map<String, Value>,
    projection: TranscriptProjection,
) -> (Value, bool) {
    let mut out = Map::new();
    out.insert("type".into(), Value::String("toolCall".into()));
    if let Some(id) = block.get("id").and_then(Value::as_str) {
        out.insert("id".into(), Value::String(id.to_string()));
    }
    if let Some(name) = block.get("name").and_then(Value::as_str) {
        out.insert("name".into(), Value::String(name.to_string()));
    }
    let (args, omitted) = compact_args_for(
        block.get("arguments").or_else(|| block.get("args")),
        projection,
    );
    out.insert("arguments".into(), args);
    if omitted {
        out.insert("piNBodyOmitted".into(), Value::Bool(true));
    }
    (Value::Object(out), omitted)
}

struct AssistantEndSummary {
    value: Value,
    has_raw_range: bool,
    text_len: usize,
    thinking_indices: HashSet<u64>,
    tool_call_ids: HashSet<String>,
    tool_call_indices: HashSet<u64>,
}

fn compact_assistant_message(
    msg: &Map<String, Value>,
    projection: TranscriptProjection,
) -> AssistantEndSummary {
    let mut out = Map::new();
    let mut has_raw_range = false;
    let mut text_len = 0usize;
    let mut thinking_indices = HashSet::new();
    let mut tool_call_ids = HashSet::new();
    let mut tool_call_indices = HashSet::new();

    out.insert("role".into(), Value::String("assistant".into()));
    for key in [
        "id",
        "errorMessage",
        "stopReason",
        "isError",
        "provider",
        "model",
        "responseModel",
        "piNCacheTtlMs",
        "piNCacheReadPerMillion",
        "piNReasoningDrop",
        "timestamp",
        "durationMs",
    ] {
        if let Some(val) = msg.get(key) {
            out.insert(key.into(), val.clone());
        }
    }
    if let Some(usage) = msg.get("usage").and_then(Value::as_object) {
        let mut usage_out = Map::new();
        for key in ["input", "output", "cacheRead", "cacheWrite"] {
            if let Some(val) = usage.get(key) {
                usage_out.insert(key.into(), val.clone());
            }
        }
        if let Some(cost) = usage.get("cost").and_then(Value::as_object) {
            let mut cost_out = Map::new();
            for key in ["input", "output", "cacheRead", "cacheWrite", "total"] {
                if let Some(val) = cost.get(key) {
                    cost_out.insert(key.into(), val.clone());
                }
            }
            if !cost_out.is_empty() {
                usage_out.insert("cost".into(), Value::Object(cost_out));
            }
        }
        if !usage_out.is_empty() {
            out.insert("usage".into(), Value::Object(usage_out));
        }
    }
    if let Some(diagnostics) = msg.get("diagnostics").and_then(Value::as_array) {
        let mut kept = Vec::new();
        for entry in diagnostics {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let Some(kind) = obj.get("type").and_then(Value::as_str) else {
                continue;
            };
            if kind != "anthropic_input_transformations" && kind != "openai_input_transformations" {
                continue;
            }
            let Some(transforms) = obj
                .get("details")
                .and_then(|d| d.get("transformations"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let compact_transforms: Vec<Value> = transforms
                .iter()
                .filter_map(|t| {
                    let t_obj = t.as_object()?;
                    let mut next = Map::new();
                    if let Some(val) = t_obj.get("type") {
                        next.insert("type".into(), val.clone());
                    }
                    if let Some(val) = t_obj.get("reason") {
                        next.insert("reason".into(), val.clone());
                    }
                    if next.is_empty() {
                        None
                    } else {
                        Some(Value::Object(next))
                    }
                })
                .collect();
            if !compact_transforms.is_empty() {
                kept.push(json!({
                    "type": kind,
                    "details": { "transformations": compact_transforms }
                }));
            }
        }
        if !kept.is_empty() {
            out.insert("diagnostics".into(), Value::Array(kept));
        }
    }
    if let Some(content) = msg.get("content") {
        match content {
            Value::Array(parts) => {
                let mut compact_parts = Vec::with_capacity(parts.len());
                for (index, part) in parts.iter().enumerate() {
                    let Some(obj) = part.as_object() else {
                        continue;
                    };
                    match obj.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = obj.get("text").and_then(Value::as_str) {
                                text_len += text.len();
                                compact_parts.push(json!({ "type": "text", "text": text }));
                            }
                        }
                        Some("thinking") => {
                            thinking_indices.insert(index as u64);
                            let thinking = obj
                                .get("thinking")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let trimmed_chars = thinking.trim().chars().count();
                            let inline = projection == TranscriptProjection::CardShell
                                && thinking.len() <= CARD_SHELL_INLINE_BYTES;
                            if inline {
                                compact_parts.push(json!({
                                    "type": "thinking",
                                    "thinking": thinking,
                                }));
                            } else {
                                let omitted = !thinking.trim().is_empty();
                                has_raw_range |= omitted;
                                let mut part_out = Map::new();
                                part_out.insert("type".into(), Value::String("thinking".into()));
                                part_out.insert("thinking".into(), Value::String(String::new()));
                                if omitted {
                                    part_out.insert("piNBodyOmitted".into(), Value::Bool(true));
                                    part_out.insert(
                                        "piNThinkingChars".into(),
                                        Value::Number((trimmed_chars as u64).into()),
                                    );
                                }
                                compact_parts.push(Value::Object(part_out));
                            }
                        }
                        Some("toolCall") => {
                            tool_call_indices.insert(index as u64);
                            if let Some(id) = obj.get("id").and_then(Value::as_str) {
                                tool_call_ids.insert(id.to_string());
                            }
                            let (block, omitted) = compact_tool_call_block(obj, projection);
                            has_raw_range |= omitted;
                            compact_parts.push(block);
                        }
                        _ => {}
                    }
                }
                out.insert("content".into(), Value::Array(compact_parts));
            }
            Value::String(text) => {
                text_len += text.len();
                out.insert("content".into(), Value::String(text.clone()));
            }
            _ => {}
        }
    }
    AssistantEndSummary {
        value: Value::Object(out),
        has_raw_range,
        text_len,
        thinking_indices,
        tool_call_ids,
        tool_call_indices,
    }
}

fn project_file_activity(
    event: &Map<String, Value>,
    source_details: Option<&Value>,
    out: &mut Map<String, Value>,
    details: &mut Map<String, Value>,
) {
    let Some(tool @ ("write" | "edit")) = event.get("toolName").and_then(Value::as_str) else {
        return; // Bash activity uses the command, even when it measured file changes.
    };
    if event.get(MUTATION_APPLIED) == Some(&Value::Bool(true)) {
        out.insert(MUTATION_APPLIED.into(), Value::Bool(true));
    }
    let changes = compact_file_changes(event);
    let incomplete = event.get(FILE_COVERAGE_INCOMPLETE) == Some(&Value::Bool(true));
    if tool == "write" {
        let created = source_details
            .and_then(|details| details["piNCreatedFile"].as_bool())
            .or_else(|| {
                // Older logs have only the tool-local observation. A net change
                // can describe a creation by an earlier tool call.
                (!incomplete
                    && changes.as_ref().is_some_and(|items| {
                        items.len() == 1 && items[0]["status"] == "added"
                    }))
                .then_some(true)
            });
        if let Some(created) = created {
            details.insert("piNCreatedFile".into(), Value::Bool(created));
        }
    }
    if let Some(changes) = changes {
        out.insert("piNFileChanges".into(), Value::Array(changes));
    }
    if incomplete {
        out.insert(FILE_COVERAGE_INCOMPLETE.into(), Value::Bool(true));
    }
}

// A Pi session may contain only the parent result. Keep the nested call
// receipts for replay without copying file bodies or arbitrary tool payloads.
// Match Pi's record count limit and also cap the entire display snapshot.
fn project_nested_calls(msg: &Map<String, Value>, out: &mut Map<String, Value>) {
    let Some(snapshot) = msg.get("nestedCalls") else {
        return;
    };
    let Some(calls) = snapshot["calls"].as_array() else {
        return;
    };
    let mut records = Vec::new();
    let mut remaining = DISPLAY_TOOL_PREVIEW_BYTES;
    for call in calls.iter().take(256) {
        let (Some(id), Some(name), Some(status)) = (
            call["id"].as_str(),
            call["name"].as_str(),
            call["status"].as_str(),
        ) else {
            continue;
        };
        if !matches!(status, "ok" | "error" | "unfinished") {
            continue;
        }
        let mut record = json!({"id": id, "name": name, "status": status});
        if let Some(ms) = call["durationMs"].as_u64() {
            record["durationMs"] = ms.into();
        }
        if let Some(error) = call["error"].as_str() {
            record["error"] = truncate_inline(error, MAX_COMPACT_ARG_CHARS).0.into();
        }
        let (args, omitted) = compact_args_for(call.get("arguments"), TranscriptProjection::Summary);
        if args.as_object().is_some_and(|args| !args.is_empty()) {
            record["arguments"] = args;
        }
        if omitted || call.get("argumentsBytes").is_some() {
            record["argsTruncated"] = true.into();
        }
        let bytes = record.to_string().len() + 1;
        if bytes > remaining {
            break;
        }
        remaining -= bytes;
        records.push(record);
    }
    let complete = snapshot["complete"] == true && records.len() == calls.len();
    let mut summary = Map::new();
    summary.insert("calls".into(), Value::Array(records));
    summary.insert("complete".into(), Value::Bool(complete));
    out.insert("nestedCalls".into(), Value::Object(summary));
}

/// A read image is a standalone row even when its text is omitted. Copy only
/// the display reference, never inline image bytes from a Pi session.
fn project_read_image(tool: Option<&Value>, content: Option<&Value>, out: &mut Map<String, Value>) {
    if !matches!(tool.and_then(Value::as_str), Some("read" | "view_file")) {
        return;
    }
    let Some(part) = content
        .and_then(Value::as_array)
        .and_then(|parts| parts.iter().find(|part| part["type"] == "image"))
    else {
        return;
    };
    let mut image = json!({"type":"image", "omitted":true});
    if let Some(mime) = part["mimeType"].as_str().filter(|mime| mime.len() <= 64) {
        image["mimeType"] = mime.into();
    }
    if let Some(value) = part.get("piNReadImageId") {
        // A corrupted snapshot must not turn into a preview of today's file.
        let Some(id) = value
            .as_str()
            .filter(|id| crate::attachment_inputs::valid_read_image_id(id))
        else {
            return;
        };
        image["piNReadImageId"] = id.into();
    } else if part["omitted"] != true && !part["data"].as_str().is_some_and(|data| !data.is_empty())
    {
        return;
    }
    let parts = out.entry("content").or_insert_with(|| json!([]));
    if let Some(parts) = parts.as_array_mut() {
        parts.push(image);
    }
}

fn compact_tool_result_message(
    msg: &Map<String, Value>,
    projection: TranscriptProjection,
    raw_range: [usize; 2],
) -> Value {
    let mut out = Map::new();
    out.insert("role".into(), Value::String("toolResult".into()));
    project_nested_calls(msg, &mut out);
    for key in ["toolCallId", "parentToolCallId", "toolName", "isError", "durationMs", "piNResultBody"] {
        if let Some(val) = msg.get(key) {
            out.insert(key.into(), val.clone());
        }
    }
    let text = extract_result_text(msg.get("content"));
    let inline = projection == TranscriptProjection::CardShell && text.len() <= CARD_SHELL_INLINE_BYTES;
    let (mut details, truncated) = compact_result_details(msg.get("toolName"), msg.get("details"), &text);
    project_file_activity(msg, msg.get("details"), &mut out, &mut details);
    if !details.is_empty() {
        out.insert("details".into(), Value::Object(details));
    }

    if inline {
        if let Some(content) = msg.get("content") {
            out.insert("content".into(), truncate_result_content(content, CARD_SHELL_INLINE_BYTES));
        }
    } else if !text.is_empty() {
        out.insert("piNBodyOmitted".into(), Value::Bool(true));
        out.insert(
            "piNRawRange".into(),
            json!([raw_range[0] as u64, raw_range[1] as u64]),
        );
        if truncated {
            out.insert("piNTruncated".into(), Value::Bool(true));
        }
        if detect_subcommand_warning(&text) {
            out.insert("piNSubcommandWarning".into(), Value::Bool(true));
        }
    }
    project_read_image(msg.get("toolName"), msg.get("content"), &mut out);
    Value::Object(out)
}

enum UpdateKind {
    TextDelta { len: usize, has_think_tag: bool },
    Thinking { content_index: Option<u64> },
    ToolCall { content_index: Option<u64>, tool_call_id: Option<String> },
}

fn compact_message_update(
    event: &Map<String, Value>,
    projection: TranscriptProjection,
    raw_range: [usize; 2],
) -> Option<(Value, UpdateKind)> {
    let inner = event
        .get("assistantMessageEvent")
        .and_then(Value::as_object)?;
    let kind = inner.get("type").and_then(Value::as_str)?;
    match kind {
        "text_delta" => {
            let delta = inner.get("delta").and_then(Value::as_str)?;
            if delta.is_empty() {
                return None;
            }
            let has_think_tag = delta.contains("<think>")
                || delta.contains("</think>")
                || delta.contains("<thought>")
                || delta.contains("</thought>");
            Some((
                json!({
                    "type": "message_update",
                    "assistantMessageEvent": {
                        "type": "text_delta",
                        "delta": delta,
                    }
                }),
                UpdateKind::TextDelta {
                    len: delta.len(),
                    has_think_tag,
                },
            ))
        }
        "thinking_start" | "thinking_end" => {
            let mut inner_out = Map::new();
            inner_out.insert("type".into(), Value::String(kind.to_string()));
            let ci = inner.get("contentIndex").and_then(Value::as_u64);
            if let Some(ci) = ci {
                inner_out.insert("contentIndex".into(), Value::Number(ci.into()));
            }
            Some((
                json!({
                    "type": "message_update",
                    "assistantMessageEvent": Value::Object(inner_out),
                }),
                UpdateKind::Thinking { content_index: ci },
            ))
        }
        "toolcall_start" => {
            const MAX_TOOLCALL_CONTENT_INDEX: u64 = 1024;
            let content_index = inner.get("contentIndex").and_then(Value::as_u64)?;
            if content_index > MAX_TOOLCALL_CONTENT_INDEX {
                return None;
            }
            // Pi JSON/RPC sends identity on the start event itself. Older
            // logs only have it in the cumulative assistant snapshot.
            let part = inner
                .get("partial")
                .and_then(|p| p.get("content")?.get(content_index as usize));
            let mut start = json!({ "type": kind, "contentIndex": content_index });
            for (key, legacy_key) in [("id", "id"), ("toolName", "name")] {
                if let Some(value) = inner
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .or_else(|| part?.get(legacy_key)?.as_str())
                {
                    start[key] = value.into();
                }
            }
            let tool_call_id = start["id"].as_str().map(str::to_owned);
            Some((
                json!({ "type": "message_update", "assistantMessageEvent": start }),
                UpdateKind::ToolCall {
                    content_index: Some(content_index),
                    tool_call_id,
                },
            ))
        }
        "toolcall_end" => {
            let tool = inner.get("toolCall").and_then(Value::as_object)?;
            let ci = inner.get("contentIndex").and_then(Value::as_u64);
            let tool_call_id = tool.get("id").and_then(Value::as_str).map(str::to_owned);
            let mut inner_out = Map::new();
            inner_out.insert("type".into(), Value::String("toolcall_end".into()));
            if let Some(ci) = ci {
                inner_out.insert("contentIndex".into(), Value::Number(ci.into()));
            }
            let (block, omitted) = compact_tool_call_block(tool, projection);
            inner_out.insert("toolCall".into(), block);
            let mut out = Map::new();
            out.insert("type".into(), Value::String("message_update".into()));
            out.insert("assistantMessageEvent".into(), Value::Object(inner_out));
            if omitted {
                out.insert(
                    "piNRawRange".into(),
                    json!([raw_range[0] as u64, raw_range[1] as u64]),
                );
            }
            Some((
                Value::Object(out),
                UpdateKind::ToolCall {
                    content_index: ci,
                    tool_call_id,
                },
            ))
        }
        // Drop thinking_delta, toolcall_delta, text_start, text_end, etc.
        _ => None,
    }
}

fn strip_ansi_csi(input: &str) -> String {
    if !input.contains('\u{1b}') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

struct PendingUpdateLine {
    kind: UpdateKind,
    serialized: String,
}

#[derive(Default)]
struct PendingTurnBuffer {
    lines: Vec<PendingUpdateLine>,
    text_delta_len: usize,
    has_think_tag: bool,
}

impl PendingTurnBuffer {
    fn flush_all(&mut self, out: &mut String) {
        for item in self.lines.drain(..) {
            out.push_str(&item.serialized);
            out.push('\n');
        }
        self.text_delta_len = 0;
        self.has_think_tag = false;
    }

    fn flush_non_subsumed(&mut self, summary: &AssistantEndSummary, out: &mut String) {
        let drop_text_deltas = !self.has_think_tag && summary.text_len >= self.text_delta_len;
        for item in self.lines.drain(..) {
            let subsumed = match &item.kind {
                UpdateKind::TextDelta { .. } => drop_text_deltas,
                UpdateKind::Thinking { content_index } => match content_index {
                    Some(ci) => summary.thinking_indices.contains(ci),
                    None => !summary.thinking_indices.is_empty(),
                },
                UpdateKind::ToolCall {
                    content_index,
                    tool_call_id,
                } => {
                    tool_call_id
                        .as_deref()
                        .is_some_and(|id| summary.tool_call_ids.contains(id))
                        || content_index
                            .is_some_and(|ci| summary.tool_call_indices.contains(&ci))
                }
            };
            if !subsumed {
                out.push_str(&item.serialized);
                out.push('\n');
            }
        }
        self.text_delta_len = 0;
        self.has_think_tag = false;
    }
}

enum CompactLineResult {
    Drop,
    Emit(String),
    AssistantMessageStart(String),
    AssistantUpdate(PendingUpdateLine),
    AssistantMessageEnd(String, AssistantEndSummary),
}

fn looks_like_truncated_jsonl_event(trimmed: &str) -> bool {
    if trimmed.len() <= 2048 {
        return false;
    }
    let Some(rest) = trimmed.strip_prefix("{\"") else {
        return false;
    };
    // Match `{"<key>":` regardless of serde_json's alphabetical key ordering
    // (e.g. `piNReceivedAt`, `durationMs`, `assistantMessageEvent`, `args`, `type`).
    let Some(quote_end) = rest.find('"') else {
        return false;
    };
    if quote_end == 0 || quote_end > 64 {
        return false;
    }
    if !rest[..quote_end]
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    rest[quote_end + 1..].trim_start().starts_with(':')
}

fn is_fast_droppable_json_line(trimmed: &str) -> bool {
    // Fast pre-checks for the highest-volume droppable events to avoid parsing
    // megabytes of stdout progress, reasoning deltas, or aggregate turn/agent
    // snapshots. Account for both `"type"`-first fixtures and serde_json's
    // alphabetical key order (`piNReceivedAt` / `assistantMessageEvent` first,
    // `"type"` near the end).
    if (trimmed.starts_with(r#"{"type":"tool_execution_update""#)
        || trimmed.starts_with(r#"{"type": "tool_execution_update""#)
        || trimmed.ends_with(r#","type":"tool_execution_update"}"#))
        && !trimmed.contains(r#""parentToolCallId""#)
    {
        return true;
    }
    if trimmed.ends_with(r#","type":"turn_end"}"#)
        || trimmed.ends_with(r#","type":"agent_end"}"#)
        || trimmed.ends_with(r#","type":"agent_end","willRetry":false}"#)
        || trimmed.ends_with(r#","type":"agent_end","willRetry":true}"#)
    {
        return true;
    }
    let is_message_update = trimmed.starts_with(r#"{"type":"message_update""#)
        || trimmed.starts_with(r#"{"type": "message_update""#)
        || (trimmed.starts_with(r#"{"assistantMessageEvent":"#)
            && trimmed.ends_with(r#","type":"message_update"}"#));
    is_message_update
        && !trimmed.contains(r#""text_delta""#)
        && !trimmed.contains(r#""thinking_start""#)
        && !trimmed.contains(r#""thinking_end""#)
        && !trimmed.contains(r#""toolcall_start""#)
        && !trimmed.contains(r#""toolcall_end""#)
}

fn compact_json_line(
    trimmed: &str,
    raw_line_start: usize,
    raw_line_end: usize,
    projection: TranscriptProjection,
) -> CompactLineResult {
    let raw_range = [raw_line_start, raw_line_end];
    if is_fast_droppable_json_line(trimmed) {
        return CompactLineResult::Drop;
    }

    let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) else {
        // Never dump truncated multi-kilobyte JSONL event fragments into the
        // transcript as assistant plaintext.
        if looks_like_truncated_jsonl_event(trimmed) {
            return CompactLineResult::Drop;
        }
        return CompactLineResult::Emit(trimmed.to_string());
    };
    let Some(obj) = parsed.as_object_mut() else {
        return CompactLineResult::Emit(trimmed.to_string());
    };
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        // A bounded tail may begin mid-script. Keep the child's identity,
        // never the cumulative partial result.
        "tool_execution_update" if !obj.contains_key("parentToolCallId") => CompactLineResult::Drop,
        "message_update" => {
            let Some((mut val, update_kind)) = compact_message_update(obj, projection, raw_range) else {
                return CompactLineResult::Drop;
            };
            if let Some(timing) = obj.remove("piNTiming") {
                val["piNTiming"] = timing;
            }
            match serde_json::to_string(&val) {
                Ok(serialized) => CompactLineResult::AssistantUpdate(PendingUpdateLine {
                    kind: update_kind,
                    serialized,
                }),
                Err(_) => CompactLineResult::Drop,
            }
        }
        "tool_execution_start" | "tool_execution_update" => {
            let mut out = Map::new();
            out.insert("type".into(), Value::String(kind.into()));
            for key in ["toolCallId", "parentToolCallId", "toolName"] {
                if let Some(val) = obj.get(key) {
                    out.insert(key.into(), val.clone());
                }
            }
            if kind == "tool_execution_start" {
                let (args, omitted) = compact_args_for(obj.get("args"), projection);
                out.insert("args".into(), args);
                if omitted {
                    out.insert("piNBodyOmitted".into(), Value::Bool(true));
                    out.insert(
                        "piNRawRange".into(),
                        json!([raw_line_start as u64, raw_line_end as u64]),
                    );
                }
            }
            serde_json::to_string(&Value::Object(out))
                .map(CompactLineResult::Emit)
                .unwrap_or(CompactLineResult::Drop)
        }
        "tool_execution_end" => {
            let mut out = Map::new();
            out.insert("type".into(), Value::String("tool_execution_end".into()));
            for key in ["toolCallId", "parentToolCallId", "toolName", "isError", "durationMs"] {
                if let Some(val) = obj.get(key) {
                    out.insert(key.into(), val.clone());
                }
            }
            let result_obj = obj.get("result").and_then(Value::as_object);
            let text = extract_result_text(result_obj.and_then(|r| r.get("content")));
            let inline = projection == TranscriptProjection::CardShell
                && text.len() <= CARD_SHELL_INLINE_BYTES;

            let mut result_out = Map::new();
            let source_details = result_obj.and_then(|r| r.get("details"));
            let (mut details, truncated) = compact_result_details(obj.get("toolName"), source_details, &text);
            project_file_activity(obj, source_details, &mut out, &mut details);
            if !details.is_empty() {
                result_out.insert("details".into(), Value::Object(details));
            }
            if inline {
                if let Some(content) = result_obj.and_then(|r| r.get("content")) {
                    result_out.insert(
                        "content".into(),
                        truncate_result_content(content, CARD_SHELL_INLINE_BYTES),
                    );
                }
            } else if !text.is_empty() {
                out.insert("piNBodyOmitted".into(), Value::Bool(true));
                out.insert(
                    "piNRawRange".into(),
                    json!([raw_line_start as u64, raw_line_end as u64]),
                );
                if truncated {
                    out.insert("piNTruncated".into(), Value::Bool(true));
                }
                if detect_subcommand_warning(&text) {
                    out.insert("piNSubcommandWarning".into(), Value::Bool(true));
                }
            }
            project_read_image(
                obj.get("toolName"),
                result_obj.and_then(|r| r.get("content")),
                &mut result_out,
            );
            if !result_out.is_empty() {
                out.insert("result".into(), Value::Object(result_out));
            }
            serde_json::to_string(&Value::Object(out))
                .map(CompactLineResult::Emit)
                .unwrap_or(CompactLineResult::Drop)
        }
        "message_start" | "message_end" | "message" => {
            let role = obj
                .get("message")
                .and_then(|m| m.get("role"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match role {
                "user" => {
                    // Preserve user messages verbatim with exact original byte offset
                    // so inline steer matching and message editing remain byte-accurate.
                    obj.insert(
                        "piNByteOffset".into(),
                        Value::Number((raw_line_start as u64).into()),
                    );
                    serde_json::to_string(&parsed)
                        .map(CompactLineResult::Emit)
                        .unwrap_or(CompactLineResult::Drop)
                }
                "toolResult" => {
                    let Some(msg) = obj.get("message").and_then(Value::as_object) else {
                        return CompactLineResult::Drop;
                    };
                    let mut out = Map::new();
                    out.insert("type".into(), Value::String(kind.to_string()));
                    if let Some(id) = obj.get("id") {
                        out.insert("id".into(), id.clone());
                    }
                    out.insert(
                        "message".into(),
                        compact_tool_result_message(msg, projection, raw_range),
                    );
                    serde_json::to_string(&Value::Object(out))
                        .map(CompactLineResult::Emit)
                        .unwrap_or(CompactLineResult::Drop)
                }
                "assistant" => {
                    if kind == "message_start" {
                        return CompactLineResult::AssistantMessageStart(
                            r#"{"type":"message_start","message":{"role":"assistant"}}"#.to_string(),
                        );
                    }
                    let Some(msg) = obj.get("message").and_then(Value::as_object) else {
                        return CompactLineResult::Drop;
                    };
                    let summary = compact_assistant_message(msg, projection);
                    let mut out = Map::new();
                    out.insert("type".into(), Value::String(kind.to_string()));
                    if let Some(id) = obj.get("id") {
                        out.insert("id".into(), id.clone());
                    }
                    // Keep the completion receipt separate from the Pi message's
                    // start timestamp, which also identifies the branch checkpoint.
                    if let Some(time) = obj.get("piNReceivedAt").or_else(|| obj.get("timestamp")) {
                        out.insert("timestamp".into(), time.clone());
                    }
                    if let Some(timing) = obj.get("piNTiming") {
                        out.insert("piNTiming".into(), timing.clone());
                    }
                    if summary.has_raw_range {
                        out.insert(
                            "piNRawRange".into(),
                            json!([raw_line_start as u64, raw_line_end as u64]),
                        );
                    }
                    out.insert("message".into(), summary.value.clone());
                    match serde_json::to_string(&Value::Object(out)) {
                        Ok(serialized) if kind == "message_end" => {
                            CompactLineResult::AssistantMessageEnd(serialized, summary)
                        }
                        Ok(serialized) => CompactLineResult::Emit(serialized),
                        Err(_) => CompactLineResult::Drop,
                    }
                }
                _ => CompactLineResult::Emit(trimmed.to_string()),
            }
        }
        "usage" => {
            if obj.get("kind").and_then(Value::as_str) == Some("cache_warm") {
                CompactLineResult::Emit(trimmed.to_string())
            } else {
                CompactLineResult::Drop
            }
        }
        "entry_appended" => {
            let is_cache_warm = obj
                .get("entry")
                .and_then(Value::as_object)
                .is_some_and(|e| {
                    e.get("type").and_then(Value::as_str) == Some("usage")
                        && e.get("kind").and_then(Value::as_str) == Some("cache_warm")
                });
            if is_cache_warm {
                CompactLineResult::Emit(trimmed.to_string())
            } else {
                CompactLineResult::Drop
            }
        }
        "extension_error"
        | "branch_summary"
        | "compaction"
        | "compaction_start"
        | "compaction_end"
        | "pi_n_bash_backgrounded"
        | "pi_n_process_started"
        | "pi_n_process_exited"
        | "pi_n_planning_source"
        | "session" => CompactLineResult::Emit(trimmed.to_string()),
        _ => CompactLineResult::Drop,
    }
}

/// Compact a raw UTF-8 log slice starting at `base_offset` with an explicit projection
/// and settled-deduplication flag.
pub fn compact_transcript_chunk_with_options(
    raw: &str,
    base_offset: usize,
    leading_fragment: bool,
    projection: TranscriptProjection,
    settled: bool,
) -> String {
    let mut in_final_response = false;
    compact_transcript_chunk_stateful(
        raw,
        base_offset,
        leading_fragment,
        projection,
        settled,
        &mut in_final_response,
    )
}

fn compact_transcript_chunk_stateful(
    raw: &str,
    base_offset: usize,
    leading_fragment: bool,
    projection: TranscriptProjection,
    settled: bool,
    in_final_response: &mut bool,
) -> String {
    let mut out = String::new();
    let mut offset = base_offset;
    let mut first = true;
    let mut pending = PendingTurnBuffer::default();

    for segment in raw.split_inclusive('\n') {
        let line_offset = offset;
        offset += segment.len();
        let line_end = offset;
        let has_newline = segment.ends_with('\n');
        let line = segment.strip_suffix('\n').unwrap_or(segment);
        let clean = line.strip_suffix('\r').unwrap_or(line);

        if first && leading_fragment {
            first = false;
            continue;
        }
        first = false;

        let trimmed = clean.trim();
        if trimmed.is_empty() {
            if *in_final_response {
                out.push('\n');
            }
            continue;
        }

        if *in_final_response {
            if trimmed.starts_with('{')
                && trimmed.contains(r#""pi_n_planning_source""#)
                && serde_json::from_str::<Value>(trimmed)
                    .ok()
                    .and_then(|v| {
                        v.get("type")
                            .and_then(Value::as_str)
                            .map(|t| t == "pi_n_planning_source")
                    })
                    .unwrap_or(false)
            {
                *in_final_response = false;
                out.push_str(trimmed);
                out.push('\n');
            } else {
                out.push_str(clean);
                if has_newline {
                    out.push('\n');
                }
            }
            continue;
        }

        if trimmed == FINAL_RESPONSE_MARKER
            || strip_ansi_csi(trimmed).trim() == FINAL_RESPONSE_MARKER
        {
            pending.flush_all(&mut out);
            *in_final_response = true;
            out.push_str(clean);
            out.push('\n');
            continue;
        }

        if trimmed.starts_with('{') {
            match compact_json_line(trimmed, line_offset, line_end, projection) {
                CompactLineResult::Drop => {}
                CompactLineResult::Emit(compacted) => {
                    pending.flush_all(&mut out);
                    out.push_str(&compacted);
                    out.push('\n');
                }
                CompactLineResult::AssistantMessageStart(compacted) => {
                    pending.flush_all(&mut out);
                    out.push_str(&compacted);
                    out.push('\n');
                }
                CompactLineResult::AssistantUpdate(update) => {
                    if settled {
                        if let UpdateKind::TextDelta { len, has_think_tag } = update.kind {
                            pending.text_delta_len += len;
                            pending.has_think_tag |= has_think_tag;
                        }
                        pending.lines.push(update);
                    } else {
                        out.push_str(&update.serialized);
                        out.push('\n');
                    }
                }
                CompactLineResult::AssistantMessageEnd(compacted, summary) => {
                    if settled {
                        pending.flush_non_subsumed(&summary, &mut out);
                    } else {
                        pending.flush_all(&mut out);
                    }
                    out.push_str(&compacted);
                    out.push('\n');
                }
            }
        } else {
            pending.flush_all(&mut out);
            // Plain stdout / [stderr] lines stay intact.
            out.push_str(clean);
            if has_newline {
                out.push('\n');
            }
        }
    }

    pending.flush_all(&mut out);
    out
}

/// Backward-compatible wrapper for Summary projection without settled deduplication.
pub fn compact_transcript_chunk(raw: &str, base_offset: usize, leading_fragment: bool) -> String {
    compact_transcript_chunk_with_options(
        raw,
        base_offset,
        leading_fragment,
        TranscriptProjection::Summary,
        false,
    )
}

/// Compact a forward raw slice `[start_offset .. start_offset + raw.len()]`.
/// When `reached_eof` is false, stops at the last newline so a JSONL line split
/// by the forward read ceiling is resumed cleanly on the next poll.
pub fn compact_forward_chunk_with_options(
    raw: &str,
    start_offset: usize,
    reached_eof: bool,
    projection: TranscriptProjection,
    settled: bool,
) -> (String, usize) {
    if raw.is_empty() {
        return (String::new(), 0);
    }
    let slice = if reached_eof {
        raw
    } else if let Some(last_nl) = raw.rfind('\n') {
        &raw[..=last_nl]
    } else {
        // A single line exceeded the forward chunk ceiling without a newline.
        // Advance past it instead of stalling at `consumed == 0`, and drop
        // truncated JSONL event fragments rather than emitting raw JSON text.
        if raw.trim_start().starts_with('{') {
            return (String::new(), raw.len());
        }
        raw
    };
    (
        compact_transcript_chunk_with_options(slice, start_offset, false, projection, settled),
        slice.len(),
    )
}

pub fn compact_forward_chunk(raw: &str, start_offset: usize, reached_eof: bool) -> (String, usize) {
    compact_forward_chunk_with_options(
        raw,
        start_offset,
        reached_eof,
        TranscriptProjection::Summary,
        false,
    )
}

/// Scan backward from `end` in raw chunks, projecting until `compact_limit` bytes
/// of projected output have been produced, `0` is reached, or `MAX_COMPACT_RAW_SCAN_BYTES`
/// of raw bytes have been inspected. Returns `(projected_content, start_offset)` where
/// `start_offset` is aligned to an exact line boundary (or `0`).
pub fn compact_tail_pages_with_options<F>(
    end: usize,
    compact_limit: usize,
    projection: TranscriptProjection,
    settled: bool,
    mut read_raw_tail: F,
) -> Result<(String, usize), String>
where
    F: FnMut(usize, usize) -> Result<(usize, String), String>,
{
    if end == 0 {
        return Ok((String::new(), 0));
    }
    struct TailChunk {
        base_offset: usize,
        raw: Option<String>,
        compacted: String,
        ended_in_final: bool,
    }
    const MAX_RETAINED_RAW_BYTES: usize = 8 * 1024 * 1024;
    let mut cursor = end;
    let mut tail_carry = String::new();
    let mut tail_carry_bytes = 0usize;
    let mut discarding_oversized_line = false;
    let mut chunks: Vec<TailChunk> = Vec::new();
    let mut retained_raw_bytes = 0usize;
    let mut compacted_bytes = 0usize;
    let mut raw_scanned = 0usize;

    let push_chunk = |chunks: &mut Vec<TailChunk>,
                      retained_raw_bytes: &mut usize,
                      compacted_bytes: &mut usize,
                      body: &str,
                      base_offset: usize| {
        let mut ended_in_final = false;
        let compacted = compact_transcript_chunk_stateful(
            body,
            base_offset,
            false,
            projection,
            settled,
            &mut ended_in_final,
        );
        *compacted_bytes += compacted.len();
        let raw = if *retained_raw_bytes + body.len() <= MAX_RETAINED_RAW_BYTES {
            *retained_raw_bytes += body.len();
            Some(body.to_string())
        } else {
            None
        };
        chunks.push(TailChunk {
            base_offset,
            raw,
            compacted,
            ended_in_final,
        });
    };

    while cursor > 0
        && (compacted_bytes < compact_limit || discarding_oversized_line)
        && raw_scanned < MAX_COMPACT_RAW_SCAN_BYTES
    {
        let (chunk_start, raw) = read_raw_tail(cursor, COMPACT_RAW_CHUNK_BYTES)?;
        if chunk_start >= cursor || raw.is_empty() {
            break;
        }
        raw_scanned += cursor - chunk_start;

        let combined = if discarding_oversized_line {
            // The line whose tail exceeded MAX_SPLIT_LINE_CARRY_BYTES extends
            // leftward into `raw`. Drop everything after the last newline in
            // `raw` so its truncated prefix is never emitted as plaintext.
            let Some(last_nl) = raw.rfind('\n') else {
                cursor = chunk_start;
                if chunk_start == 0 {
                    break;
                }
                continue;
            };
            discarding_oversized_line = false;
            if compacted_bytes >= compact_limit {
                // We already satisfied the page budget and just aligned to the
                // start of the skipped oversized line.
                cursor = chunk_start + last_nl + 1;
                tail_carry_bytes = 0;
                break;
            }
            raw[..=last_nl].to_string()
        } else if tail_carry.is_empty() {
            raw
        } else {
            let mut merged = String::with_capacity(raw.len() + tail_carry.len());
            merged.push_str(&raw);
            merged.push_str(&tail_carry);
            merged
        };
        tail_carry.clear();
        tail_carry_bytes = 0;

        if chunk_start == 0 {
            push_chunk(
                &mut chunks,
                &mut retained_raw_bytes,
                &mut compacted_bytes,
                &combined,
                0,
            );
            cursor = 0;
            break;
        }

        if let Some(first_nl) = combined.find('\n') {
            let prefix_len = first_nl + 1;
            let body = &combined[prefix_len..];
            if !body.is_empty() {
                push_chunk(
                    &mut chunks,
                    &mut retained_raw_bytes,
                    &mut compacted_bytes,
                    body,
                    chunk_start + prefix_len,
                );
            }
            if prefix_len <= MAX_SPLIT_LINE_CARRY_BYTES {
                tail_carry = combined[..prefix_len].to_string();
                tail_carry_bytes = prefix_len;
            } else {
                discarding_oversized_line = true;
            }
        } else if combined.len() <= MAX_SPLIT_LINE_CARRY_BYTES {
            tail_carry = combined;
            tail_carry_bytes = tail_carry.len();
        } else {
            discarding_oversized_line = true;
        }
        cursor = chunk_start;
    }

    // Propagate `in_final_response` forward across chunk boundaries so JSON or
    // blank lines inside a multi-chunk final response are preserved intact.
    if chunks.iter().any(|c| c.ended_in_final) {
        let mut in_final = false;
        for chunk in chunks.iter_mut().rev() {
            if in_final {
                if let Some(raw) = &chunk.raw {
                    chunk.compacted = compact_transcript_chunk_stateful(
                        raw,
                        chunk.base_offset,
                        false,
                        projection,
                        settled,
                        &mut in_final,
                    );
                } else {
                    in_final = chunk.ended_in_final;
                }
            } else {
                in_final = chunk.ended_in_final;
            }
        }
    }

    let start_offset = if cursor == 0 {
        0
    } else if cursor + tail_carry_bytes < end {
        cursor + tail_carry_bytes
    } else {
        cursor
    };
    let total_len: usize = chunks.iter().map(|c| c.compacted.len()).sum();
    let mut result = String::with_capacity(total_len);
    for chunk in chunks.into_iter().rev() {
        result.push_str(&chunk.compacted);
    }
    Ok((result, start_offset))
}

pub fn compact_tail_pages<F>(
    end: usize,
    compact_limit: usize,
    read_raw_tail: F,
) -> Result<(String, usize), String>
where
    F: FnMut(usize, usize) -> Result<(usize, String), String>,
{
    compact_tail_pages_with_options(
        end,
        compact_limit,
        TranscriptProjection::Summary,
        false,
        read_raw_tail,
    )
}

/// Hydrate selected raw JSONL line(s) for on-demand card expansion, applying
/// server-side 100 KiB display truncation so multi-MB outputs never cross the
/// HTTP/IPC boundary only to be truncated by the browser.
pub fn hydrate_raw_slice(raw: &str, base_offset: usize) -> String {
    let mut out = String::new();
    let mut offset = base_offset;
    for segment in raw.split_inclusive('\n') {
        let line_start = offset;
        offset += segment.len();
        let line_end = offset;
        let line = segment.strip_suffix('\n').unwrap_or(segment);
        let trimmed = line.strip_suffix('\r').unwrap_or(line).trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = parsed.as_object() else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let hydrated = match kind {
            "tool_execution_start" => {
                let mut next = Map::new();
                next.insert("type".into(), Value::String("tool_execution_start".into()));
                for key in ["toolCallId", "parentToolCallId", "toolName"] {
                    if let Some(val) = obj.get(key) {
                        next.insert(key.into(), val.clone());
                    }
                }
                if let Some(args) = obj.get("args") {
                    let (bounded, truncated) = truncate_json_strings(args, DISPLAY_TOOL_PREVIEW_BYTES);
                    next.insert("args".into(), bounded);
                    if truncated || obj.get("argsTruncated").and_then(Value::as_bool) == Some(true) {
                        next.insert("argsTruncated".into(), Value::Bool(true));
                    }
                }
                next.insert(
                    "piNRawRange".into(),
                    json!([line_start as u64, line_end as u64]),
                );
                Some(Value::Object(next))
            }
            "tool_execution_end" => {
                let mut next = Map::new();
                next.insert("type".into(), Value::String("tool_execution_end".into()));
                for key in ["toolCallId", "parentToolCallId", "toolName", "isError", "durationMs"] {
                    if let Some(val) = obj.get(key) {
                        next.insert(key.into(), val.clone());
                    }
                }
                if let Some(result_obj) = obj.get("result").and_then(Value::as_object) {
                    let mut result_next = Map::new();
                    if let Some(content) = result_obj.get("content") {
                        result_next.insert(
                            "content".into(),
                            truncate_result_content(content, DISPLAY_TOOL_PREVIEW_BYTES),
                        );
                    }
                    if let Some(details) = result_obj.get("details") {
                        result_next.insert("details".into(), details.clone());
                    }
                    next.insert("result".into(), Value::Object(result_next));
                }
                next.insert(
                    "piNRawRange".into(),
                    json!([line_start as u64, line_end as u64]),
                );
                Some(Value::Object(next))
            }
            "message_update" => {
                let Some(inner) = obj.get("assistantMessageEvent").and_then(Value::as_object) else {
                    continue;
                };
                if inner.get("type").and_then(Value::as_str) != Some("toolcall_end") {
                    continue;
                }
                let Some(tool) = inner.get("toolCall").and_then(Value::as_object) else {
                    continue;
                };
                let mut tool_next = Map::new();
                tool_next.insert("type".into(), Value::String("toolCall".into()));
                for key in ["id", "name"] {
                    if let Some(val) = tool.get(key) {
                        tool_next.insert(key.into(), val.clone());
                    }
                }
                if let Some(args) = tool.get("arguments").or_else(|| tool.get("args")) {
                    let (bounded, truncated) = truncate_json_strings(args, DISPLAY_TOOL_PREVIEW_BYTES);
                    tool_next.insert("arguments".into(), bounded);
                    if truncated || tool.get("argsTruncated").and_then(Value::as_bool) == Some(true) {
                        tool_next.insert("argsTruncated".into(), Value::Bool(true));
                    }
                }
                let mut inner_next = Map::new();
                inner_next.insert("type".into(), Value::String("toolcall_end".into()));
                if let Some(ci) = inner.get("contentIndex") {
                    inner_next.insert("contentIndex".into(), ci.clone());
                }
                inner_next.insert("toolCall".into(), Value::Object(tool_next));
                Some(json!({
                    "type": "message_update",
                    "assistantMessageEvent": Value::Object(inner_next),
                    "piNRawRange": [line_start as u64, line_end as u64],
                }))
            }
            "message_end" | "message" => {
                let Some(msg) = obj.get("message").and_then(Value::as_object) else {
                    continue;
                };
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
                match role {
                    "assistant" => {
                        let mut msg_next = Map::new();
                        msg_next.insert("role".into(), Value::String("assistant".into()));
                        if let Some(Value::Array(parts)) = msg.get("content") {
                            let mut parts_next = Vec::with_capacity(parts.len());
                            for part in parts {
                                let Some(p) = part.as_object() else {
                                    continue;
                                };
                                match p.get("type").and_then(Value::as_str) {
                                    Some("thinking") => {
                                        let thinking = p
                                            .get("thinking")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        parts_next.push(json!({
                                            "type": "thinking",
                                            "thinking": thinking,
                                        }));
                                    }
                                    Some("toolCall") => {
                                        let mut block = Map::new();
                                        block.insert("type".into(), Value::String("toolCall".into()));
                                        for key in ["id", "name"] {
                                            if let Some(val) = p.get(key) {
                                                block.insert(key.into(), val.clone());
                                            }
                                        }
                                        if let Some(args) = p.get("arguments").or_else(|| p.get("args")) {
                                            let (bounded, truncated) =
                                                truncate_json_strings(args, DISPLAY_TOOL_PREVIEW_BYTES);
                                            block.insert("arguments".into(), bounded);
                                            if truncated
                                                || p.get("argsTruncated").and_then(Value::as_bool)
                                                    == Some(true)
                                            {
                                                block.insert("argsTruncated".into(), Value::Bool(true));
                                            }
                                        }
                                        parts_next.push(Value::Object(block));
                                    }
                                    Some("text") => {
                                        // Preserve original array indices so contentIndex matches!
                                        parts_next.push(json!({ "type": "text", "text": "" }));
                                    }
                                    _ => {
                                        parts_next.push(json!({ "type": "other" }));
                                    }
                                }
                            }
                            msg_next.insert("content".into(), Value::Array(parts_next));
                        }
                        Some(json!({
                            "type": kind,
                            "message": Value::Object(msg_next),
                            "piNRawRange": [line_start as u64, line_end as u64],
                        }))
                    }
                    "toolResult" => {
                        let mut msg_next = Map::new();
                        msg_next.insert("role".into(), Value::String("toolResult".into()));
                        project_nested_calls(msg, &mut msg_next);
                        for key in ["toolCallId", "parentToolCallId", "toolName", "isError", "durationMs", "details", "piNResultBody"] {
                            if let Some(val) = msg.get(key) {
                                msg_next.insert(key.into(), val.clone());
                            }
                        }
                        if let Some(content) = msg.get("content") {
                            msg_next.insert(
                                "content".into(),
                                truncate_result_content(content, DISPLAY_TOOL_PREVIEW_BYTES),
                            );
                        }
                        Some(json!({
                            "type": kind,
                            "message": Value::Object(msg_next),
                            "piNRawRange": [line_start as u64, line_end as u64],
                        }))
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        if let Some(val) = hydrated {
            if let Ok(text) = serde_json::to_string(&val) {
                out.push_str(&text);
                out.push('\n');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_image_projections_retain_references_without_inline_data() {
        let image = json!({"type":"image", "mimeType":"image/png", "data":"UNWANTED",
            "piNReadImageId":"a".repeat(40)});
        let content = json!([{"type":"text","text":"Read image file [image/png]"}, image]);
        let raw = [
            json!({"type":"tool_execution_end","toolName":"read","result":{"content":content}}),
            json!({"type":"message","message":{"role":"toolResult","toolName":"read",
                "content":[{"type":"image","mimeType":"image/png","omitted":true}]}}),
            json!({"type":"tool_execution_end","toolName":"bash","result":{"content":content}}),
            json!({"type":"tool_execution_end","toolName":"read","result":{"content":[
                {"type":"image","omitted":true,"piNReadImageId":"malformed"}
            ]}}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        for projection in [
            TranscriptProjection::Summary,
            TranscriptProjection::CardShell,
        ] {
            let compacted = compact_transcript_chunk_with_options(&raw, 0, false, projection, true);
            assert!(!compacted.contains("UNWANTED"));
            let rows: Vec<Value> = compacted
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let parts = rows[0]["result"]["content"].as_array().unwrap();
            assert_eq!(
                parts.last().unwrap()["piNReadImageId"],
                image["piNReadImageId"]
            );
            assert_eq!(
                parts.len(),
                if projection == TranscriptProjection::Summary {
                    1
                } else {
                    2
                }
            );
            assert_eq!(rows[1]["message"]["content"][0]["type"], "image");
            assert!(!rows[2].to_string().contains("piNReadImageId"));
            assert!(rows[3]["result"]["content"][0].is_null());
        }
    }

    #[test]
    fn background_bash_receipt_and_final_result_keep_distinct_statuses() {
        let receipt = json!([{"type":"text","text":"Started background bash job abc.\nFull output: /log"}]);
        let events = [
            json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"a",
                "result":{"details":{"jobId":"abc","backgroundStatus":"launched"}, "content":receipt}}),
            json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"a",
                "isError":true, "durationMs":1010, "result":{"details":{"backgroundStatus":"failed",
                    "exitCode":7, "truncation":{"truncated":false}}, "content":[{"type":"text","text":"Full output: /log"}]}}),
            json!({"type":"message", "message":{"role":"toolResult","toolName":"bash","toolCallId":"old",
                "content":receipt}}),
            json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"inline",
                "result":{"content":[{"type":"text","text":"[Output truncated; showing tail]\nend\nFull output: /log"}]}}),
            json!({"type":"tool_execution_end", "toolName":"codemode", "toolCallId":"script",
                "result":{"details":{"backgroundStatus":"launched","jobId":"script"}}}),
            json!({"type":"tool_execution_end", "toolName":"codemode", "toolCallId":"script",
                "result":{"details":{"backgroundStatus":"stopped","calls":[
                    {"id":"script/?","name":"docs__search","status":"cancelled","error":"cancelled"}
                ]}}}),
            json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"echo",
                "result":{"details":{"bashStatus":"completed","exitCode":0}, "content":receipt}}),
            json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"script/1",
                "parentToolCallId":"script", "result":{"details":{"exitCode":0}, "content":receipt}}),
        ];
        let raw = events.iter().map(Value::to_string).collect::<Vec<_>>().join("\n") + "\n";
        for projection in [TranscriptProjection::Summary, TranscriptProjection::CardShell] {
            let compacted = compact_transcript_chunk_with_options(&raw, 0, false, projection, true);
            let rows: Vec<Value> = compacted.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
            assert_eq!(rows.len(), 8);
            assert_eq!(rows[4]["result"]["details"]["backgroundStatus"], "launched");
            assert_eq!(rows[5]["result"]["details"]["backgroundStatus"], "stopped");
            assert_eq!(rows[5]["result"]["details"]["piNCalls"]["failed"], 1);
            assert_eq!(rows[5]["result"]["details"]["piNCalls"]["issues"][0]["error"], "cancelled");
            assert_eq!(rows[6]["result"]["details"]["bashStatus"], "completed");
            assert!(rows[6]["result"]["details"]["backgroundStatus"].is_null());
            assert_eq!(rows[7]["result"]["details"]["exitCode"], 0);
            assert!(rows[7]["result"]["details"]["backgroundStatus"].is_null());
            assert_eq!(rows[0]["result"]["details"]["backgroundStatus"], "launched");
            assert_eq!(rows[1]["result"]["details"]["backgroundStatus"], "failed");
            assert_eq!(rows[1]["result"]["details"]["exitCode"], 7);
            assert_eq!(rows[1]["durationMs"], 1010);
            assert!(
                rows[2]["message"]["details"]["backgroundStatus"].is_null(),
                "receipt-shaped text is not a background fact"
            );
            assert!(rows[0]["piNTruncated"].is_null());
            assert!(rows[1]["piNTruncated"].is_null());
            assert!(rows[2]["message"]["piNTruncated"].is_null());
            if projection == TranscriptProjection::Summary {
                assert_eq!(rows[3]["piNTruncated"], true);
                assert!(!compacted.contains("/log"));
            }
        }
    }

    #[test]
    fn nested_tools_keep_parent_ids_and_bounded_session_receipts() {
        let events = [
            json!({"type":"tool_execution_start", "toolName":"write", "toolCallId":"c/1",
                "parentToolCallId":"c", "args":{"path":"note.md","content":"body".repeat(5000)}}),
            json!({"type":"tool_execution_update", "toolName":"write", "toolCallId":"c/1",
                "parentToolCallId":"c", "partialResult":{"content":"progress"}}),
            json!({"type":"tool_execution_end", "toolName":"write", "toolCallId":"c/1",
                "parentToolCallId":"c", "result":{"details":{"piNCreatedFile":true}}}),
            json!({"type":"message", "message":{"role":"toolResult", "toolCallId":"c",
                "toolName":"codemode", "nestedCalls":{"complete":true, "calls":[
                    {"id":"c/1","name":"write","status":"ok","durationMs":42,
                        "arguments":{"path":"note.md","content":"private body"}},
                    {"id":"c/2","name":"bash","status":"error","error":"failed",
                        "arguments":{"command":"false"},"result":"private result"}
                ]}}}),
        ];
        let raw = events.iter().map(Value::to_string).collect::<Vec<_>>().join("\n") + "\n";
        for projection in [TranscriptProjection::Summary, TranscriptProjection::CardShell] {
            let compact = compact_transcript_chunk_with_options(&raw, 0, false, projection, true);
            assert!(!compact.contains("body") && !compact.contains("private") && !compact.contains("progress"));
            let rows: Vec<Value> = compact.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
            assert_eq!(rows.len(), 4);
            for event in &rows[..3] {
                assert_eq!(event["parentToolCallId"], "c");
                assert_eq!(event["toolCallId"], "c/1");
            }
            assert_eq!(rows[2]["result"]["details"]["piNCreatedFile"], true);
            let snapshot = &rows[3]["message"]["nestedCalls"];
            assert_eq!(snapshot["calls"][0]["arguments"], json!({"path":"note.md"}));
            assert_eq!(snapshot["calls"][0]["argsTruncated"], true);
            assert_eq!(snapshot["calls"][0]["durationMs"], 42);
            assert_eq!(snapshot["calls"][1]["error"], "failed");
        }
        let hydrated = hydrate_raw_slice(&raw, 0);
        assert_eq!(hydrated.matches("parentToolCallId").count(), 2);
        assert!(hydrated.contains("nestedCalls"));
        assert!(!hydrated.contains("private"));

        let mut message = events[3].clone();
        let call = json!({"id":"c/1", "name":"read", "status":"ok"});
        message["message"]["nestedCalls"]["calls"] = Value::Array(vec![call; 300]);
        let compact = compact_transcript_chunk(&message.to_string(), 0, false);
        let row: Value = serde_json::from_str(&compact).unwrap();
        assert_eq!(row["message"]["nestedCalls"]["complete"], false);
        assert_eq!(row["message"]["nestedCalls"]["calls"].as_array().unwrap().len(), 256);
    }

    #[test]
    fn strips_tool_results_thinking_and_updates_while_keeping_text_and_metadata() {
        let huge_output = "A".repeat(50_000);
        let huge_thinking = "T".repeat(20_000);
        let huge_write = "W".repeat(30_000);
        let raw = [
            serde_json::to_string(&json!({
                "type": "message_end",
                "message": { "role": "user", "content": [{ "type": "text", "text": "Fix bug" }] }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "thinking_delta", "delta": "step", "partial": { "content": [{ "type": "thinking", "thinking": huge_thinking }] } }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "tool_execution_start",
                "toolCallId": "call-1",
                "toolName": "write",
                "args": { "path": "src/app.ts", "content": huge_write }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "tool_execution_update",
                "toolCallId": "call-1",
                "toolName": "bash",
                "partialResult": { "content": [{ "type": "text", "text": huge_output }] }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "tool_execution_end",
                "toolCallId": "call-1",
                "toolName": "write",
                "isError": false,
                "result": { "content": [{ "type": "text", "text": huge_output }], "details": { "exitCode": 0 } }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": huge_thinking },
                        { "type": "toolCall", "id": "call-1", "name": "write", "arguments": { "path": "src/app.ts", "content": huge_write } },
                        { "type": "text", "text": "Updated src/app.ts cleanly." }
                    ]
                }
            }))
            .unwrap(),
        ]
        .join("\n")
            + "\n";

        let compacted = compact_transcript_chunk(&raw, 100, false);
        assert!(compacted.len() < 1600, "compacted len={}", compacted.len());
        assert!(!compacted.contains("AAAA"));
        assert!(!compacted.contains("TTTT"));
        assert!(!compacted.contains("WWWW"));
        assert!(compacted.contains("Updated src/app.ts cleanly."));
        assert!(compacted.contains(r#""path":"src/app.ts""#));
        assert!(compacted.contains(r#""piNByteOffset":100"#));
        assert!(compacted.contains(r#""piNRawRange":"#));
        assert!(compacted.contains(r#""piNBodyOmitted":true"#));
    }

    #[test]
    fn codemode_and_mcp_keep_native_truncation_warnings() {
        let warning = "Warning: truncated output (original token count: 9000)\nTotal output lines: 5\n\n...";
        for (tool, prefix) in [
            ("codemode", "Script completed\nWall time 0.2 seconds\nOutput:\n"),
            ("mcp__docs__read", ""),
        ] {
            let text = format!("{prefix}{warning}\n\n[Full output: report.txt (read with offset/limit)]");
            let raw = json!({"type":"tool_execution_end","toolName":tool,"toolCallId":"output",
                "result":{"content":[{"type":"text","text":text}]}}).to_string();
            let compact = compact_transcript_chunk(&raw, 0, false);
            let event: Value = serde_json::from_str(&compact).unwrap();
            assert_eq!(event["piNTruncated"], true);
            let explicit = json!({"truncation":{"truncated":false}});
            assert!(!compact_result_details(None, Some(&explicit), &text).1);
        }
    }

    #[test]
    fn codemode_copy_boundaries_survive_background_projection_and_reload() {
        // JS indices count UTF-16 code units. A non-ASCII output must
        // retain the same boundaries through all of the Rust projections.
        let frame = json!({
            "type":"pi_n_bash_result", "toolName":"codemode", "toolCallId":"script",
            "jobId":"job", "durationMs":750, "isError":false,
            "result":{"content":[{"type":"text", "text":"report\n🚀\nlog"}],
                "details":{"backgroundStatus":"completed", "calls":[],
                    "truncation":{"truncated":false}, "piNOutputStart":7, "piNOutputEnd":9}}
        });
        let event = crate::engine::project_background_end(&frame).unwrap();
        let raw = format!("{event}\n");
        for text in [
            hydrate_raw_slice(&raw, 0),
            compact_transcript_chunk_with_options(&raw, 0, false, TranscriptProjection::CardShell, true),
            compact_transcript_chunk(&raw, 0, false),
        ] {
            let row: Value = serde_json::from_str(&text).unwrap();
            let details = &row["result"]["details"];
            assert_eq!(details["piNOutputStart"], 7);
            assert_eq!(details["piNOutputEnd"], 9);
        }
    }

    #[test]
    fn codemode_preserves_child_links_and_summarizes_nested_calls() {
        let calls = json!([
            {"status": "ok", "args": "private input"},
            {"status": "error"},
            {"status": "cancelled"}
        ]);
        let raw = [
            json!({"type":"tool_execution_start","toolName":"read","toolCallId":"child",
                "parentToolCallId":"script","args":{"path":"README.md"}}),
            json!({"type":"tool_execution_end","toolName":"read","toolCallId":"child",
                "parentToolCallId":"script","result":{"details":{"calls":calls}}}),
            json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"script",
                "isError":false,"result":{"details":{"calls":calls}}}),
            json!({"type":"message","message":{"role":"toolResult","toolName":"codemode",
                "toolCallId":"script","details":{"calls":calls}}}),
            json!({"type":"message","message":{"role":"toolResult","toolName":"read",
                "toolCallId":"child","parentToolCallId":"script"}}),
        ]
        .map(|event| format!("{event}\n"))
        .concat();
        let linked = |text: &str| {
            let rows: Vec<Value> = text
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(rows[0]["parentToolCallId"], "script");
            assert_eq!(rows[1]["parentToolCallId"], "script");
            assert!(rows[2].get("parentToolCallId").is_none());
            assert_eq!(rows[4]["message"]["parentToolCallId"], "script");
            rows
        };
        linked(&hydrate_raw_slice(&raw, 0));
        for mode in [TranscriptProjection::Summary, TranscriptProjection::CardShell] {
            let projected = compact_transcript_chunk_with_options(&raw, 0, false, mode, true);
            let rows = linked(&projected);
            assert!(!projected.contains("private input"));
            assert!(rows[1]["result"]["details"].is_null());
            assert_eq!(rows[2]["isError"], false);
            let expected = json!({"piNCalls":{"total":3,"failed":2}});
            assert_eq!(rows[2]["result"]["details"], expected);
            assert_eq!(rows[3]["message"]["details"], expected);
        }
    }

    #[test]
    fn compact_file_activity_preserves_creation_and_path_without_patch_bodies() {
        let path = " notes\\draft.txt ";
        let added = json!({(path): {"item": {"status":"added"}, "patch":"private"}});
        let end = |id: &str, tool: &str, evidence: Value| {
            json!({"type":"tool_execution_end", "toolName":tool, "toolCallId":id, "piNFileEvidence":evidence})
        };
        let mut filtered = end("filtered", "write", added.clone());
        filtered["isError"] = json!(true);
        filtered[MUTATION_APPLIED] = json!(true);
        let mut overwrite = end("overwrite", "write", added.clone());
        overwrite["result"]["details"]["piNCreatedFile"] = json!(false);
        let mut partial = end("partial", "write", added.clone());
        partial[FILE_COVERAGE_INCOMPLETE] = json!(true);
        let raw = [
            end("legacy", "write", added.clone()),
            overwrite,
            partial,
            end("net", "write", json!({(path): {"item":{"status":"modified"}, "net":{"item":{"status":"added"}}}})),
            end("mixed", "write", json!({(path): {"item":{"status":"added"}}, "z.txt":null})),
            end("bash", "bash", added),
            json!({"type":"message","message":{"role":"toolResult","toolName":"write","toolCallId":"session",
                "details":{"piNCreatedFile":true}}}),
            filtered,
        ]
        .map(|event| format!("{event}\n"))
        .concat();
        for mode in [TranscriptProjection::Summary, TranscriptProjection::CardShell] {
            let projected = compact_transcript_chunk_with_options(&raw, 0, false, mode, true);
            assert!(!projected.contains("private"));
            let events: Vec<Value> = projected.lines()
                .map(|line| serde_json::from_str(line).unwrap()).collect();
            assert_eq!(events[0]["piNFileChanges"][0], json!({"path":path, "status":"added"}));
            assert!(events[0]["piNFileEvidence"].is_null());
            let created = |i: usize| events[i]["result"]["details"]["piNCreatedFile"].as_bool();
            assert_eq!(created(0), Some(true));
            assert_eq!(created(1), Some(false));
            assert_eq!(created(2), None);
            assert_eq!(events[2][FILE_COVERAGE_INCOMPLETE], true);
            assert_eq!(created(3), None);
            assert_eq!(created(4), None);
            assert_eq!(events[4]["piNFileChanges"].as_array().unwrap().len(), 2);
            assert!(events[4]["piNFileChanges"][1].is_null());
            assert!(events[5]["piNFileChanges"].is_null());
            assert_eq!(events[6]["message"]["details"]["piNCreatedFile"], true);
            assert_eq!(events[7]["isError"], true);
            assert_eq!(events[7][MUTATION_APPLIED], true);
            assert_eq!(events[7]["piNFileChanges"][0]["status"], "added");
        }
    }

    #[test]
    fn toolcall_start_preserves_identity_before_arguments_arrive() {
        let start = json!({
            "type": "toolcall_start", "contentIndex": 1, "id": "call-1", "toolName": "bash"
        });
        let legacy = json!({
            "type": "toolcall_start", "contentIndex": 1,
            "partial": { "content": [
                { "type": "thinking", "thinking": "omit" },
                { "type": "toolCall", "id": "call-1", "name": "bash", "arguments": { "command": "omit" } }
            ] }
        });
        let mut mixed = legacy.clone();
        mixed["id"] = json!("call-1");
        mixed["partial"]["content"][1]["id"] = json!("stale");
        for update in [&start, &legacy, &mixed] {
            let raw = json!({ "type": "message_update", "assistantMessageEvent": update }).to_string();
            for (mode, settled) in [
                (TranscriptProjection::Summary, false),
                (TranscriptProjection::CardShell, true),
            ] {
                let projected = compact_transcript_chunk_with_options(&raw, 0, false, mode, settled);
                let event: Value = serde_json::from_str(&projected).unwrap();
                assert_eq!(event["assistantMessageEvent"], start);
            }
        }
    }

    #[test]
    fn settled_deduplicates_streaming_deltas_subsumed_by_message_end() {
        let raw = [
            serde_json::to_string(&json!({
                "type": "message_start",
                "message": { "role": "assistant" }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "thinking_start", "contentIndex": 0 }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "thinking_end", "contentIndex": 0 }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_delta", "delta": "Hello " }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_delta", "delta": "world!" }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_end",
                "piNTiming": { "textMs": 17 },
                "message": {
                    "role": "assistant", "model": "alias", "responseModel": "served-model",
                    "piNCacheTtlMs": 3600000, "piNCacheReadPerMillion": 0.25,
                    "content": [
                        { "type": "thinking", "thinking": "Step by step" },
                        { "type": "text", "text": "Hello world!" }
                    ]
                }
            }))
            .unwrap(),
        ]
        .join("\n")
            + "\n";

        let settled_summary = compact_transcript_chunk_with_options(
            &raw,
            0,
            false,
            TranscriptProjection::Summary,
            true,
        );
        assert!(!settled_summary.contains("text_delta"));
        assert!(!settled_summary.contains("thinking_start"));
        assert!(!settled_summary.contains("thinking_end"));
        assert!(settled_summary.contains("Hello world!"));
        let end: Value = serde_json::from_str(settled_summary.lines().last().unwrap()).unwrap();
        assert_eq!(end["piNTiming"]["textMs"], 17);
        assert_eq!(end["message"]["responseModel"], "served-model");
        assert_eq!(end["message"]["piNCacheTtlMs"], 3600000);
        assert_eq!(end["message"]["piNCacheReadPerMillion"], 0.25);

        // Interrupted turn without message_end retains its streamed deltas.
        let interrupted = [
            serde_json::to_string(&json!({
                "type": "message_start",
                "message": { "role": "assistant" }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_delta", "delta": "Partial reply" }
            }))
            .unwrap(),
        ]
        .join("\n")
            + "\n";
        let settled_interrupted = compact_transcript_chunk_with_options(
            &interrupted,
            0,
            false,
            TranscriptProjection::Summary,
            true,
        );
        assert!(settled_interrupted.contains("Partial reply"));
    }

    #[test]
    fn background_bash_retains_status_and_explicit_truncation_across_projections() {
        let start = json!({"type":"tool_execution_start","toolCallId":"job","toolName":"bash",
            "args":{"command":"x".repeat(4096),"background":true}});
        let details = json!({"exitCode":7,"bashStatus":"failed","truncation":{"truncated":false}});
        let end = json!({"type":"tool_execution_end","toolCallId":"job","toolName":"bash",
            "result":{"details":details,"content":[{"type":"text","text":format!("{} Full output: log", "x".repeat(4096))}]}});
        let raw = format!("{start}\n{end}\n");
        for projection in [TranscriptProjection::Summary, TranscriptProjection::CardShell] {
            let text = compact_transcript_chunk_with_options(&raw, 0, false, projection, true);
            let events: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
            assert_eq!(events[0]["args"]["background"], true);
            assert_eq!(events[1]["result"]["details"], details);
            assert!(events[1].get("piNTruncated").is_none());
        }
    }

    #[test]
    fn card_shell_keeps_small_cards_inline_and_omits_large_bodies_with_flags() {
        let big_output = format!("{}\nnot ok 1 - failing check\n", "X".repeat(4000));
        let big_thinking = "R".repeat(4000);
        let raw = [
            serde_json::to_string(&json!({
                "type": "tool_execution_start",
                "toolCallId": "small-1",
                "toolName": "read",
                "args": { "path": "Cargo.toml", "offset": 1 }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "tool_execution_end",
                "toolCallId": "small-1",
                "toolName": "read",
                "isError": false,
                "result": { "content": [{ "type": "text", "text": "small file body" }] }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "tool_execution_end",
                "toolCallId": "big-1",
                "toolName": "bash",
                "isError": false,
                "result": { "content": [{ "type": "text", "text": big_output }], "details": { "exitCode": 0 } }
            }))
            .unwrap(),
            serde_json::to_string(&json!({
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "short thought" },
                        { "type": "thinking", "thinking": big_thinking },
                        { "type": "text", "text": "Done." }
                    ]
                }
            }))
            .unwrap(),
        ]
        .join("\n")
            + "\n";

        let projected = compact_transcript_chunk_with_options(
            &raw,
            0,
            false,
            TranscriptProjection::CardShell,
            true,
        );
        assert!(projected.contains("small file body"));
        assert!(projected.contains("short thought"));
        assert!(!projected.contains("XXXX"));
        assert!(!projected.contains("RRRR"));
        assert!(projected.contains(r#""piNSubcommandWarning":true"#));
        assert!(projected.contains(r#""piNThinkingChars":4000"#));

        // Hydrate the exact big tool_execution_end line and verify server-side truncation.
        let big_line: Value = projected
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find(|v| v["toolCallId"] == "big-1")
            .unwrap();
        let range = big_line["piNRawRange"].as_array().unwrap();
        let start = range[0].as_u64().unwrap() as usize;
        let end = range[1].as_u64().unwrap() as usize;
        let hydrated = hydrate_raw_slice(&raw[start..end], start);
        assert!(hydrated.contains("not ok 1 - failing check"));
        assert!(hydrated.contains(&"X".repeat(200)));
    }

    #[test]
    fn hydrate_raw_slice_caps_oversized_tool_output_at_100kb_utf8_safely() {
        let huge = "中".repeat(60_000); // ~180 KiB UTF-8
        let raw = format!(
            "{}\n",
            serde_json::to_string(&json!({
                "type": "tool_execution_end",
                "toolCallId": "huge-1",
                "toolName": "bash",
                "result": { "content": [{ "type": "text", "text": huge }] }
            }))
            .unwrap()
        );
        let hydrated = hydrate_raw_slice(&raw, 0);
        let parsed: Value = serde_json::from_str(hydrated.trim()).unwrap();
        let text = parsed["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.len() <= DISPLAY_TOOL_PREVIEW_BYTES);
        assert!(text.ends_with("\n..."));
    }

    #[test]
    fn compact_tail_pages_reassembles_lines_split_across_raw_chunks() {
        let mut raw = String::new();
        for idx in 0..30 {
            raw.push_str(
                &serde_json::to_string(&json!({
                    "type": "tool_execution_end",
                    "toolCallId": format!("call-{idx}"),
                    "toolName": "read",
                    "result": { "content": [{ "type": "text", "text": "R".repeat(400) }] }
                }))
                .unwrap(),
            );
            raw.push('\n');
            raw.push_str(
                &serde_json::to_string(&json!({
                    "type": "message_end",
                    "message": { "role": "assistant", "content": [{ "type": "text", "text": format!("Answer {idx}") }] }
                }))
                .unwrap(),
            );
            raw.push('\n');
        }
        // Force tiny 257-byte raw slices that split JSONL lines mid-record.
        let bytes = raw.as_bytes();
        let (compacted, start) = compact_tail_pages(bytes.len(), 64 * 1024, |before, _limit| {
            let mut s = before.saturating_sub(257);
            while s > 0 && !raw.is_char_boundary(s) {
                s -= 1;
            }
            Ok((s, raw[s..before].to_string()))
        })
        .unwrap();
        assert_eq!(start, 0);
        assert!(!compacted.contains("RRRR"));
        for idx in 0..30 {
            assert!(
                compacted.contains(&format!("Answer {idx}")),
                "missing Answer {idx}"
            );
        }
    }

    #[test]
    fn forward_and_tail_handle_ansi_final_response_and_oversized_incomplete_json() {
        let ansi_final = "\x1b[2m── Final response ──\x1b[0m\nVisible summary line\n";
        let compacted = compact_transcript_chunk(ansi_final, 0, false);
        assert!(compacted.contains("Visible summary line"));

        // Truncated giant JSONL line in a non-EOF forward chunk advances cursor without emitting raw JSON.
        let giant_fragment =
            format!(r#"{{"type":"tool_execution_end","result":"{}"#, "Z".repeat(5000));
        let (out, consumed) = compact_forward_chunk(&giant_fragment, 0, false);
        assert_eq!(consumed, giant_fragment.len());
        assert!(out.is_empty());

        // Tail scan stops at cap on a giant newline-free blob and still moves start_offset strictly backward.
        let blob = "B".repeat(2048);
        let (_text, start) = compact_tail_pages(blob.len(), 64, |before, _limit| {
            Ok((
                before.saturating_sub(1024),
                blob[before.saturating_sub(1024)..before].to_string(),
            ))
        })
        .unwrap();
        assert!(start < blob.len());
    }

    #[test]
    fn compact_tail_pages_drops_over_4mb_jsonl_line_without_leaking_prefix() {
        let before_msg = serde_json::to_string(&json!({
            "piNReceivedAt": 1000,
            "type": "message_end",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "Before giant line" }] }
        }))
        .unwrap();
        // Exceeds MAX_SPLIT_LINE_CARRY_BYTES (4 MiB) and uses alphabetical key
        // ordering (`piNReceivedAt` before `type`), matching real persisted logs.
        let oversized_agent_end = format!(
            r#"{{"piNReceivedAt":2000,"messages":[{{"content":[{{"data":"{}","mimeType":"image/jpeg","type":"image"}}],"role":"toolResult"}}],"type":"agent_end","willRetry":false}}"#,
            "QAUAFAB".repeat(700_000)
        );
        assert!(oversized_agent_end.len() > MAX_SPLIT_LINE_CARRY_BYTES);
        let after_msg = "── Final response ──\nClean final summary\n";

        let raw = format!("{before_msg}\n{oversized_agent_end}\n{after_msg}");
        let (compacted, start) = compact_tail_pages_with_options(
            raw.len(),
            64 * 1024,
            TranscriptProjection::CardShell,
            true,
            |before, limit| {
                let s = before.saturating_sub(limit);
                Ok((s, raw[s..before].to_string()))
            },
        )
        .unwrap();

        assert_eq!(start, 0);
        assert!(compacted.contains("Before giant line"));
        assert!(compacted.contains(r#""timestamp":1000"#));
        assert!(compacted.contains("Clean final summary"));
        assert!(!compacted.contains("QAUAFAB"));
        assert!(!compacted.contains("piNReceivedAt"));
    }

    #[test]
    fn compact_json_line_drops_truncated_alphabetical_events_and_fast_drops_sorted_noise() {
        let truncated_alpha = format!(
            r#"{{"piNReceivedAt":1795587678477,"messages":[{{"data":"{}"#,
            "A".repeat(4000)
        );
        assert!(compact_transcript_chunk(&truncated_alpha, 0, false).is_empty());

        let sorted_turn_end = serde_json::to_string(&json!({
            "piNReceivedAt": 100,
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "ignored" }] },
            "toolResults": [],
            "type": "turn_end"
        }))
        .unwrap();
        let sorted_thinking_delta = serde_json::to_string(&json!({
            "assistantMessageEvent": { "contentIndex": 0, "delta": "reasoning", "type": "thinking_delta" },
            "piNReceivedAt": 101,
            "type": "message_update"
        }))
        .unwrap();
        let sorted_text_delta = serde_json::to_string(&json!({
            "assistantMessageEvent": { "contentIndex": 0, "delta": "visible", "type": "text_delta" },
            "piNReceivedAt": 102,
            "type": "message_update"
        }))
        .unwrap();
        let chunk = format!("{sorted_turn_end}\n{sorted_thinking_delta}\n{sorted_text_delta}\n");
        let compacted = compact_transcript_chunk(&chunk, 0, false);
        assert!(!compacted.contains("turn_end"));
        assert!(!compacted.contains("reasoning"));
        assert!(compacted.contains("visible"));
    }

    #[test]
    fn preserves_compact_notice_metadata_and_cache_warm_entries() {
        let assistant = serde_json::to_string(&json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "provider": "openai",
                "model": "gpt-6.2-sol",
                "timestamp": 1700000000000_u64,
                "durationMs": 61000,
                "piNReasoningDrop": true,
                "content": [{ "type": "text", "text": "Done." }],
                "usage": {
                    "input": 64000,
                    "output": 400,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "cost": { "input": 0.16, "output": 0.004, "cacheRead": 0, "cacheWrite": 0, "total": 0.164 }
                },
                "diagnostics": [
                    {
                        "type": "openai_input_transformations",
                        "details": {
                            "transformations": [
                                { "type": "reasoning", "reason": "prefix_mismatch", "extraBlob": "STRIP_ME" }
                            ]
                        }
                    },
                    { "type": "unrelated_diag", "details": { "secret": "DROP_ME" } }
                ]
            }
        }))
        .unwrap();
        let warm = serde_json::to_string(&json!({
            "type": "entry_appended",
            "entry": {
                "type": "usage",
                "kind": "cache_warm",
                "provider": "anthropic",
                "model": "claude-sonnet-5-5",
                "usage": { "input": 100, "output": 0, "cacheRead": 40000, "cacheWrite": 0, "cost": { "total": 0.01 } }
            }
        }))
        .unwrap();
        let other_entry = serde_json::to_string(&json!({
            "type": "entry_appended",
            "entry": { "type": "custom", "customType": "ignore" }
        }))
        .unwrap();
        let chunk = format!("{assistant}\n{warm}\n{other_entry}\n");
        let compacted = compact_transcript_chunk(&chunk, 0, false);
        assert!(compacted.contains(r#""provider":"openai""#));
        assert!(compacted.contains(r#""model":"gpt-6.2-sol""#));
        assert!(compacted.contains(r#""durationMs":61000"#));
        assert!(compacted.contains(r#""piNReasoningDrop":true"#));
        assert!(compacted.contains(r#""input":64000"#));
        assert!(compacted.contains(r#""openai_input_transformations""#));
        assert!(compacted.contains(r#""prefix_mismatch""#));
        assert!(!compacted.contains("STRIP_ME"));
        assert!(!compacted.contains("DROP_ME"));
        assert!(compacted.contains(r#""cache_warm""#));
        assert!(!compacted.contains(r#""customType""#));
    }

    #[test]
    fn summary_projection_keeps_parallel_web_search_objective_and_marks_omitted() {
        let start = serde_json::to_string(&json!({
            "type": "tool_execution_start",
            "toolCallId": "ws-parallel",
            "toolName": "web_search",
            "args": {
                "objective": "Find official Rust tokio runtime documentation",
                "search_queries": ["tokio runtime docs", "tokio::runtime::Runtime"]
            }
        }))
        .unwrap();
        let raw = format!("{start}\n");
        let compacted = compact_transcript_chunk(&raw, 0, false);
        let parsed: Value = serde_json::from_str(compacted.trim()).unwrap();
        assert_eq!(
            parsed["args"]["objective"],
            Value::String("Find official Rust tokio runtime documentation".into())
        );
        assert!(parsed["args"].get("search_queries").is_none());
        assert_eq!(parsed["piNBodyOmitted"], Value::Bool(true));
        let range = parsed["piNRawRange"].as_array().unwrap();
        assert_eq!(range[0].as_u64().unwrap(), 0);
        assert_eq!(range[1].as_u64().unwrap(), raw.len() as u64);

        let hydrated = hydrate_raw_slice(&raw, 0);
        let hydrated_parsed: Value = serde_json::from_str(hydrated.trim()).unwrap();
        assert_eq!(
            hydrated_parsed["args"]["search_queries"],
            json!(["tokio runtime docs", "tokio::runtime::Runtime"])
        );
    }
}
