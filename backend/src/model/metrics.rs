//! Execution and planning metrics derived from Pi sessions and run state.

use super::{Execution, PlanningSummary, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheWarming {
    pub requests: usize,
    pub input_tokens: usize,
    pub cache_read: usize,
    pub consumed_tokens: usize,
    pub total_tokens: usize,
    #[serde(deserialize_with = "Option::deserialize")]
    pub cost_usd: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenUsage {
    /// Included in totals, itemized so foreground hit rates exclude replays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warming: Option<CacheWarming>,
    pub input: usize,
    pub output: usize,
    pub cache_read: usize,
    pub cache_write: usize,
    pub reasoning: usize,
    pub total_tokens: usize,
    /// New tokens consumed: uncached input + cache writes + output.
    /// Cache reads are prompt re-reads and stay out of this counter.
    pub consumed_tokens: usize,
}

impl TokenUsage {
    /// Read one message's reported counters. Provider totals are not
    /// assumed additive: Pi reports each category separately.
    pub(crate) fn from_message_usage(u: &serde_json::Value) -> TokenUsage {
        let count = |key: &str| u.get(key).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let input = count("input");
        let output = count("output");
        let cache_write = count("cacheWrite");
        TokenUsage {
            warming: None,
            input,
            output,
            cache_read: count("cacheRead"),
            cache_write,
            reasoning: count("reasoning"),
            total_tokens: count("totalTokens"),
            consumed_tokens: input.saturating_add(cache_write).saturating_add(output),
        }
    }

    /// Pi uses the provider total (including output) as the last measured
    /// context, falling back to the individual counters when it is absent.
    /// This is a snapshot, not a value to sum across model calls.
    pub(crate) fn context_tokens(&self) -> usize {
        if self.total_tokens > 0 {
            self.total_tokens
        } else {
            self.input
                .saturating_add(self.output)
                .saturating_add(self.cache_read)
                .saturating_add(self.cache_write)
        }
    }

    /// Fold another reporting window into this running total.
    pub(crate) fn accumulate(&mut self, other: &TokenUsage) {
        if let Some(warm) = &other.warming {
            if let Some(total) = &mut self.warming {
                total.requests = total.requests.saturating_add(warm.requests);
                total.input_tokens = total.input_tokens.saturating_add(warm.input_tokens);
                total.cache_read = total.cache_read.saturating_add(warm.cache_read);
                total.consumed_tokens = total.consumed_tokens.saturating_add(warm.consumed_tokens);
                total.total_tokens = total.total_tokens.saturating_add(warm.total_tokens);
                total.cost_usd = total.cost_usd.zip(warm.cost_usd).map(|(a, b)| a + b);
            } else {
                self.warming = Some(warm.clone());
            }
        }
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.consumed_tokens = self
            .consumed_tokens
            .saturating_add(other.consumed_tokens);
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanningRoleMetrics {
    pub model: String,
    /// Pi session this role's process wrote to. A resumed Planner turn keeps
    /// the Run's single Planner conversation, so usage groups by this ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event: Option<String>,
    pub duration_seconds: f64,
    pub assistant_messages: usize,
    pub tools: usize,
    pub tool_errors: usize,
    pub usage: TokenUsage,
    /// Latest context estimate and its high-water mark. Context is a snapshot,
    /// so it never accumulates like `usage`.
    pub context_tokens: usize,
    pub context_peak: usize,
    /// Pi's projected session context, including trailing messages and edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<SessionContext>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct CommitSummary {
    pub head: String,
    pub subject: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionMetrics {
    pub duration_seconds: f64,
    pub assistant_messages: usize,
    pub tools: usize,
    pub tool_errors: usize,
    /// In-flight calls keyed by Pi call ID, including overlapping tool runs.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub active_tools: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<CommitSummary>,
    pub usage: TokenUsage,
    /// Context of the latest successful model call, not a cumulative token count.
    pub context_tokens: usize,
    /// Largest context estimate seen in this Execution; it may exceed the
    /// current value after compaction or a context edit.
    pub context_peak: usize,
    /// Pi's projected session context and actual model window, when reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<SessionContext>,
    /// Actual model/thinking selected by this Execution's Pi session. Kept
    /// separately from mutable Node Agent settings so session details never
    /// claim that a finished run used the model newly configured for a retry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunMetrics {
    pub total_duration_seconds: f64,
    pub planning_duration_seconds: f64,
    pub execution_duration_seconds: f64,
    pub assistant_messages: usize,
    pub tools: usize,
    pub tool_errors: usize,
    pub total_usage: TokenUsage,
    pub planning_usage: TokenUsage,
    pub execution_usage: TokenUsage,
    /// Pi's latest projected session context, plus its high-water mark.
    /// Context is a per-turn snapshot; summing turns would count cached prompt
    /// re-reads and overstate the window a session actually occupied.
    pub session_context: BTreeMap<String, SessionContext>,
    /// Cumulative usage per Pi session. A follow-up, retry or Planner turn
    /// resumes its session file, so the session's tokens keep accumulating
    /// across Executions and turns instead of restarting on every attempt.
    pub session_usage: BTreeMap<String, TokenUsage>,
}

/// Context a Pi session held, in tokens, as the newest turn saw it.
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionContext {
    pub tokens: usize,
    pub peak: usize,
    /// Actual window recorded by Pi. Missing capacity remains unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<usize>,
}

/// Ordering of the latest context per session, shared by full and incremental folds.
#[derive(Clone, Debug, Default)]
pub struct MetricContextIndex {
    order: BTreeMap<String, (u64, usize)>,
}

impl MetricContextIndex {
    fn record(
        &mut self,
        contexts: &mut BTreeMap<String, SessionContext>,
        session_id: &str,
        tokens: usize,
        peak: usize,
        snapshot: Option<&SessionContext>,
        stamp: (u64, usize),
    ) {
        // An explicit unknown after compaction supersedes a previous count.
        // A high-water mark alone does not establish the latest context.
        if snapshot.is_none() && tokens == 0 && peak == 0 {
            return;
        }
        let entry = contexts.entry(session_id.to_string()).or_default();
        entry.peak = entry.peak.max(peak).max(tokens).max(snapshot.map_or(0, |c| c.peak));
        if (snapshot.is_none() && tokens == 0)
            || stamp < self.order.get(session_id).copied().unwrap_or_default()
        {
            return;
        }
        entry.tokens = snapshot.map_or(tokens, |c| c.tokens);
        entry.window = snapshot.and_then(|c| c.window);
        self.order.insert(session_id.to_string(), stamp);
    }
}

/// Apply an explicitly reported Pi session estimate. Null tokens mean unknown,
/// not the previous pre-compaction value; a missing window stays unknown.
pub(crate) fn record_context_usage(
    value: &serde_json::Value,
    tokens: &mut usize,
    peak: &mut usize,
    snapshot: &mut Option<SessionContext>,
) -> bool {
    if crate::transcript::kind(value) != crate::transcript::Kind::Context {
        return false;
    }
    let count = |key: &str| {
        value
            .get(key)
            .and_then(|v| v.as_u64())
            .and_then(|v| usize::try_from(v).ok())
    };
    let next_tokens = count("tokens").unwrap_or(0);
    let next_peak = (*peak).max(next_tokens);
    let next_snapshot = Some(SessionContext {
        tokens: next_tokens,
        peak: next_peak,
        window: count("window").filter(|window| *window > 0),
    });
    if *tokens == next_tokens && *peak == next_peak && *snapshot == next_snapshot {
        return false;
    }
    *tokens = next_tokens;
    *peak = next_peak;
    *snapshot = next_snapshot;
    true
}

/// A capacity observed for one model must not be reused after a model change.
pub(crate) fn record_context_model(
    model: &mut Option<String>,
    snapshot: &mut Option<SessionContext>,
    next: String,
) {
    if model.as_ref().is_some_and(|previous| previous != &next) {
        if let Some(context) = snapshot {
            context.window = None;
        }
    }
    *model = Some(next);
}

/// Until the next Pi projection arrives, use the last successful assistant's
/// provider total as an approximation. Do not count failed or incomplete turns.
pub(crate) fn record_assistant_context(
    stop: Option<&str>,
    usage: &TokenUsage,
    tokens: &mut usize,
    peak: &mut usize,
    snapshot: &mut Option<SessionContext>,
) {
    if matches!(stop, Some("error" | "aborted"))
        || (stop.is_none()
            && usage.output > 0
            && usage.input == 0
            && usage.cache_read == 0
            && usage.cache_write == 0)
    {
        return;
    }
    let count = usage.context_tokens();
    if count == 0 {
        return;
    }
    *tokens = count;
    *peak = (*peak).max(count);
    if let Some(context) = snapshot {
        context.tokens = count;
        context.peak = *peak;
    }
}

fn fold_execution_metric_event(
    metrics: &mut ExecutionMetrics,
    observed_thinking: Option<&mut Option<String>>,
    value: &serde_json::Value,
) {
    use crate::transcript::{metric, Metric};
    let Some(fact) = metric(value) else { return };
    match fact {
        Metric::Exited(elapsed) => {
            metrics.active_tools.clear();
            metrics.duration_seconds += elapsed.unwrap_or(0.) / 1000.;
        }
        Metric::Charge(usage) => metrics.usage.accumulate(&TokenUsage::from_message_usage(usage)),
        Metric::Assistant { model, thinking, completed, usage, stop } => {
            if let Some(next) = model {
                record_context_model(&mut metrics.model, &mut metrics.context_usage, next);
            }
            if let Some(level) = thinking {
                *observed_thinking.unwrap_or(&mut metrics.thinking_level) = Some(level.to_owned());
            }
            metrics.assistant_messages += usize::from(completed);
            if let Some(usage) = usage {
                let turn = TokenUsage::from_message_usage(usage);
                record_assistant_context(stop, &turn, &mut metrics.context_tokens,
                    &mut metrics.context_peak, &mut metrics.context_usage);
                metrics.usage.accumulate(&turn);
            }
        }
        Metric::Context => {
            record_context_usage(value, &mut metrics.context_tokens,
                &mut metrics.context_peak, &mut metrics.context_usage);
        }
        Metric::Model(next) => record_context_model(&mut metrics.model, &mut metrics.context_usage, next),
        Metric::Reasoning(level) => metrics.thinking_level = Some(level.to_owned()),
        Metric::Commit { head, subject } => {
            metrics.commit = Some(CommitSummary {
                head: head.to_owned(), subject: subject.chars().take(160).collect(),
            });
        }
        Metric::ToolStarted { id, name } => {
            metrics.tools += 1;
            metrics.active_tools.insert(id.to_owned(), name.to_owned());
        }
        Metric::ToolEnded { id, failed } => {
            if let Some(id) = id { metrics.active_tools.remove(id); }
            metrics.tool_errors += usize::from(failed);
        }
        Metric::Started(_) => {}
    }
}

pub fn parse_execution_metrics(
    output: &str,
    started_at: u64,
    completed_at: u64,
) -> ExecutionMetrics {
    let mut stream = MetricStream::default();
    stream.push(output);
    stream.finish("", started_at, completed_at)
}

/// Post-commit fold over a contiguous UTF-8 log prefix. The cursor is never
/// checkpointed: after a restart the store rebuilds it from bounded pages.
#[derive(Clone, Default)]
pub(crate) struct MetricStream {
    pub(crate) bytes: usize,
    pub(crate) partial: String,
    boundary: crate::transcript::RecordBoundary,
    metrics: ExecutionMetrics,
    observed: Option<String>,
}

impl MetricStream {
    fn line(&mut self, line: &str) -> bool {
        if !self.boundary.accepts(line) { return false; }
        let Some(value) = crate::transcript::live_metric_event(line) else { return false };
        fold_execution_metric_event(&mut self.metrics, Some(&mut self.observed), &value);
        true
    }

    pub(crate) fn push(&mut self, mut text: &str) -> bool {
        self.bytes += text.len();
        if self.boundary.finished { return false; }
        let mut changed = false;
        if !self.partial.is_empty() {
            let Some((end, remaining)) = text.split_once('\n') else {
                self.partial.push_str(text);
                return false;
            };
            let mut line = std::mem::take(&mut self.partial);
            line.push_str(end);
            changed |= self.line(&line);
            if self.boundary.finished { return changed; }
            text = remaining;
        }
        while let Some((line, remaining)) = text.split_once('\n') {
            changed |= self.line(line);
            if self.boundary.finished { return changed; }
            text = remaining;
        }
        self.partial.push_str(text);
        changed
    }

    /// Move the old contribution out only when a complete record changed it.
    pub(crate) fn live(&self, execution: &mut Execution) -> Option<ExecutionMetrics> {
        let mut metrics = self.metrics.clone();
        if metrics.thinking_level.is_none() { metrics.thinking_level = self.observed.clone(); }
        merge_recorded_model(&mut metrics, execution.metrics.as_ref());
        if execution.metrics.as_ref() == Some(&metrics) { return None; }
        Some(execution.metrics.replace(metrics).unwrap_or_default())
    }

    pub(crate) fn finish(mut self, tail: &str, start: u64, end: u64) -> ExecutionMetrics {
        self.push(tail);
        let last = std::mem::take(&mut self.partial);
        self.line(&last);
        if self.metrics.thinking_level.is_none() { self.metrics.thinking_level = self.observed; }
        if self.metrics.duration_seconds == 0.0 && start > 0 {
            self.metrics.duration_seconds = end.saturating_sub(start) as f64 / 1000.0;
        }
        self.metrics
    }
}

/// Completion replaces the pre-launch model placeholder with parsed live
/// metrics. Keep the recorded actual model when the transcript never produced
/// an assistant message (for example an immediate provider failure).
pub(super) fn merge_recorded_model(
    metrics: &mut ExecutionMetrics,
    previous: Option<&ExecutionMetrics>,
) {
    let Some(previous) = previous else { return };
    if metrics.model.is_none() {
        metrics.model = previous.model.clone();
    }
    if metrics.thinking_level.is_none() {
        metrics.thinking_level = previous.thinking_level.clone();
    }
}

impl Snapshot {
    pub fn compute_run_metrics(&self) -> RunMetrics {
        self.fold_run_metrics(&mut MetricContextIndex::default())
    }

    pub(crate) fn rebuild_run_metrics(&mut self) {
        let mut index = MetricContextIndex::default();
        self.run_metrics = Some(self.fold_run_metrics(&mut index));
        self.indexes.metric_context_index = Some(index);
    }

    fn fold_run_metrics(&self, index: &mut MetricContextIndex) -> RunMetrics {
        // Pi reports uncached input, cache reads, and output per assistant
        // message. Summing them yields processed-token volume across all model
        // calls, not a unique-context size; cache reads repeat the prompt.
        let mut planning_duration = 0.0;
        let mut planning_messages = 0;
        let mut planning_tools = 0;
        let mut planning_tool_errors = 0;
        let mut planning_usage = TokenUsage::default();
        // Sessions group by the Pi conversation file: a follow-up, retry or
        // Planner turn resumes one, so its tokens belong to the same session.
        let mut session_usage: BTreeMap<String, TokenUsage> = BTreeMap::new();
        let mut session_context: BTreeMap<String, SessionContext> = BTreeMap::new();

        let mut planning_turns: Vec<&PlanningSummary> = self.indexes.planning_turns.values().collect();
        if let Some(planning) = &self.mode.compile_view().planning {
            let missing_turn = if planning.planning_id.is_empty() {
                planning_turns.is_empty()
            } else {
                !self.indexes.planning_turns.contains_key(&planning.planning_id)
            };
            if missing_turn {
                planning_turns.push(planning);
            }
        }
        for planning in planning_turns {
            planning_duration += planning.total_planning_duration;
            for metrics in planning.roles.values() {
                planning_messages += metrics.assistant_messages;
                planning_tools += metrics.tools;
                planning_tool_errors += metrics.tool_errors;
                planning_usage.accumulate(&metrics.usage);
                if let Some(session_id) = metrics.session_id.as_deref() {
                    session_usage
                        .entry(session_id.to_string())
                        .or_default()
                        .accumulate(&metrics.usage);
                    let stamp = metrics
                        .last_event
                        .as_deref()
                        .and_then(|value| value.parse::<u64>().ok())
                        .unwrap_or(0);
                    index.record(
                        &mut session_context,
                        session_id,
                        metrics.context_tokens,
                        metrics.context_peak,
                        metrics.context_usage.as_ref(),
                        (stamp, 0),
                    );
                }
            }
        }

        // The Planner's session need not have the same id as the Run (e.g.
        // imported history). Classify refreshes by the actual role metrics.
        for (id, session) in &mut session_usage {
            if let Some(usage) = self.warm_usage.get(id) {
                session.accumulate(usage);
                planning_usage.accumulate(usage);
            }
        }
        let mut exec_duration = 0.0;
        let mut exec_messages = 0;
        let mut exec_tools = 0;
        let mut exec_tool_errors = 0;
        let mut exec_usage = TokenUsage::default();

        for (position, exec) in self.executions.iter().chain(&self.mode.compile_view().mergers).enumerate() {
            if let Some(metrics) = &exec.metrics {
                exec_duration += metrics.duration_seconds;
                exec_messages += metrics.assistant_messages;
                exec_tools += metrics.tools;
                exec_tool_errors += metrics.tool_errors;
                exec_usage.accumulate(&metrics.usage);
                if !exec.session_id.is_empty() {
                    session_usage
                        .entry(exec.session_id.clone())
                        .or_default()
                        .accumulate(&metrics.usage);
                    index.record(
                        &mut session_context,
                        &exec.session_id,
                        metrics.context_tokens,
                        metrics.context_peak,
                        metrics.context_usage.as_ref(),
                        (exec.completed_at.unwrap_or(exec.started_at), position + 1),
                    );
                }
            }
        }

        // Refreshes are not assistant turns. Do not change context, duration,
        // assistant counts or the usage of an individual foreground attempt.
        for (id, usage) in &self.warm_usage {
            if let Some(session) = session_usage.get_mut(id).filter(|s| s.warming.is_none()) {
                session.accumulate(usage);
                exec_usage.accumulate(usage);
            }
        }

        let wall_clock_duration =
            if let (Some(first), Some(last)) = (self.events.first(), self.events.last()) {
                if last.timestamp >= first.timestamp {
                    (last.timestamp - first.timestamp) as f64 / 1000.0
                } else {
                    planning_duration + exec_duration
                }
            } else {
                planning_duration + exec_duration
            };

        let mut total_usage = planning_usage.clone();
        total_usage.accumulate(&exec_usage);

        RunMetrics {
            total_duration_seconds: wall_clock_duration,
            planning_duration_seconds: planning_duration,
            execution_duration_seconds: exec_duration,
            assistant_messages: planning_messages + exec_messages,
            tools: planning_tools + exec_tools,
            tool_errors: planning_tool_errors + exec_tool_errors,
            total_usage,
            planning_usage,
            execution_usage: exec_usage,
            session_context,
            session_usage,
        }
    }
}

impl RunMetrics {
    /// Only append-only foreground counters are additive. Replacements, lost
    /// high-water marks and duration changes need the canonical ordered fold.
    pub(crate) fn advance_execution(
        &mut self,
        index: &mut MetricContextIndex,
        position: usize,
        exec: &Execution,
        old: &ExecutionMetrics,
    ) -> Option<()> {
        let new = exec.metrics.as_ref()?;
        let peak = |m: &ExecutionMetrics| m.context_peak.max(m.context_tokens)
            .max(m.context_usage.as_ref().map_or(0, |c| c.peak));
        if exec.status != "running" || old.duration_seconds != new.duration_seconds
            || old.usage.warming.is_some() || new.usage.warming.is_some()
            || peak(new) < peak(old)
            || ((old.context_usage.is_some() || old.context_tokens > 0)
                && new.context_usage.is_none() && new.context_tokens == 0)
        {
            return None;
        }
        let messages = new.assistant_messages.checked_sub(old.assistant_messages)?;
        let tools = new.tools.checked_sub(old.tools)?;
        let errors = new.tool_errors.checked_sub(old.tool_errors)?;
        let a = &new.usage;
        let b = &old.usage;
        let delta = TokenUsage {
            input: a.input.checked_sub(b.input)?,
            output: a.output.checked_sub(b.output)?,
            cache_read: a.cache_read.checked_sub(b.cache_read)?,
            cache_write: a.cache_write.checked_sub(b.cache_write)?,
            reasoning: a.reasoning.checked_sub(b.reasoning)?,
            total_tokens: a.total_tokens.checked_sub(b.total_tokens)?,
            consumed_tokens: a.consumed_tokens.checked_sub(b.consumed_tokens)?,
            warming: None,
        };
        if !exec.session_id.is_empty() {
            // A new session can activate an existing warm charge. Let the full
            // fold classify it once rather than guessing its Planner ownership.
            self.session_usage.get_mut(&exec.session_id)?.accumulate(&delta);
            index.record(
                &mut self.session_context, &exec.session_id,
                new.context_tokens, new.context_peak, new.context_usage.as_ref(),
                (exec.completed_at.unwrap_or(exec.started_at), position + 1),
            );
        }
        self.assistant_messages += messages;
        self.tools += tools;
        self.tool_errors += errors;
        self.execution_usage.accumulate(&delta);
        self.total_usage.accumulate(&delta);
        Some(())
    }
}

/// Fold one streamed chunk into the running attempt's metrics.
///
/// Pi reports usage on `message_end`; folding those records as they arrive
/// lets session details show live totals. Used for detached projections or
/// after a missing cursor; terminal metrics always require a complete prefix.
pub(crate) fn accumulate_live_metrics(execution: &mut Execution, text: &str) -> bool {
    let mut before: Option<Option<ExecutionMetrics>> = None;
    for line in crate::transcript::record_lines(text) {
        let Some(value) = crate::transcript::live_metric_event(line) else { continue };
        if before.is_none() {
            before = Some(execution.metrics.clone());
        }
        let metrics = execution
            .metrics
            .get_or_insert_with(ExecutionMetrics::default);
        fold_execution_metric_event(metrics, None, &value);
    }
    match before {
        Some(prev) => execution.metrics != prev,
        None => false,
    }
}

pub fn append_live_output(execution: &mut Execution, text: &str) -> bool {
    let metrics_changed = accumulate_live_metrics(execution, text);
    execution.output.push_str(text);
    execution.output_bytes = execution.output.len();
    if execution.pid.is_none() { execution.pid = leading_pid(&execution.output); }
    metrics_changed
}

pub(crate) fn append_preview(execution: &mut Execution, text: &str, bytes: usize) {
    // Only a durable store may discard bytes. Trim in large steps so the hot
    // path does not shift a 256 KiB buffer for every small provider delta.
    const LIMIT: usize = 256 * 1024;
    let start = bytes.saturating_sub(text.len());
    if execution.pid.is_none() && start == execution.output.len() && bytes > LIMIT && start < LIMIT {
        let room = text.floor_char_boundary(LIMIT - start);
        execution.output.push_str(&text[..room]);
        execution.pid = leading_pid(&execution.output);
        execution.output.truncate(start);
    }
    if execution.output.len() + text.len() > LIMIT {
        let keep = LIMIT / 2;
        if text.len() >= keep {
            execution.output = text[text.ceil_char_boundary(text.len() - keep)..].to_owned();
        } else {
            let cut = execution.output.ceil_char_boundary(execution.output.len() + text.len() - keep);
            execution.output.drain(..cut);
            execution.output.push_str(text);
        }
    } else {
        execution.output.push_str(text);
    }
    execution.output_bytes = bytes;
    if execution.pid.is_none() && bytes == execution.output.len() {
        execution.pid = leading_pid(&execution.output);
    }
}

fn leading_pid(output: &str) -> Option<u64> {
    if !output.contains('\n') { return None; }
    crate::transcript::record_lines(output).take(16).find_map(|line| {
        if !line.contains("pi_n_process_started") && !line.contains("pi_n_session_resumed") { return None; }
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        match value["type"].as_str()? {
            "pi_n_process_started" | "pi_n_session_resumed" => value["pid"].as_u64(),
            _ => None,
        }
    })
}
