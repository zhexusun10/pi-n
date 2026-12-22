//! Execution and planning metrics derived from Pi sessions and run state.

use super::{Execution, PlanningSummary, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CacheWarming {
    pub requests: usize,
    pub input_tokens: usize,
    pub cache_read: usize,
    pub consumed_tokens: usize,
    pub total_tokens: usize,
    pub cost_usd: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    /// Included in totals, itemized so foreground hit rates exclude replays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warming: Option<CacheWarming>,
    #[serde(default)]
    pub input: usize,
    #[serde(default)]
    pub output: usize,
    #[serde(default)]
    pub cache_read: usize,
    #[serde(default)]
    pub cache_write: usize,
    #[serde(default)]
    pub reasoning: usize,
    #[serde(default)]
    pub total_tokens: usize,
    /// New tokens consumed: uncached input + cache writes + output.
    /// Cache reads are prompt re-reads and stay out of this counter.
    #[serde(default)]
    pub consumed_tokens: usize,
}

impl TokenUsage {
    // Pi rolls nested calls into their parent's toolResult. Count that message
    // once, not the child execution events, and include post-receipt charges.
    // Neither source is an assistant turn or a context-window measurement.
    fn tool_usage(event: &serde_json::Value) -> Option<&serde_json::Value> {
        let usage = match event["type"].as_str() {
            Some("message_end") if event["message"]["role"] == "toolResult" => &event["message"]["usage"],
            Some("entry_appended") if event["entry"]["type"] == "usage"
                && matches!(event["entry"]["kind"].as_str(), Some("codemode" | "bash" | "nested")) => &event["entry"]["usage"],
            _ => return None,
        };
        usage.is_object().then_some(usage)
    }

    pub(crate) fn accumulate_tool_usage(&mut self, event: &serde_json::Value) -> bool {
        let Some(usage) = Self::tool_usage(event) else { return false };
        self.accumulate(&Self::from_message_usage(usage));
        true
    }

    /// Read one message's reported counters. Provider totals are not
    /// assumed additive: Pi reports each category separately.
    pub(crate) fn from_message_usage(u: &serde_json::Value) -> TokenUsage {
        let count = |key: &str| u.get(key).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        TokenUsage {
            warming: None,
            input: count("input"),
            output: count("output"),
            cache_read: count("cacheRead"),
            cache_write: count("cacheWrite"),
            reasoning: count("reasoning"),
            total_tokens: count("totalTokens"),
            consumed_tokens: 0,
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

    /// Older checkpoints predate `consumed_tokens`; derive it from the counters
    /// when the stored value is still zero.
    pub(crate) fn backfill_consumed_tokens(&mut self) {
        if self.consumed_tokens == 0 {
            self.consumed_tokens = self
                .input
                .saturating_add(self.cache_write)
                .saturating_add(self.output);
        }
    }

    fn effective_consumed_tokens(&self) -> usize {
        if self.consumed_tokens > 0 {
            self.consumed_tokens
        } else {
            self.input
                .saturating_add(self.cache_write)
                .saturating_add(self.output)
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
            .saturating_add(other.effective_consumed_tokens());
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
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
    #[serde(default)]
    pub context_tokens: usize,
    #[serde(default)]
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
#[serde(rename_all = "camelCase")]
pub struct ExecutionMetrics {
    #[serde(default)]
    pub duration_seconds: f64,
    #[serde(default)]
    pub assistant_messages: usize,
    #[serde(default)]
    pub tools: usize,
    #[serde(default)]
    pub tool_errors: usize,
    /// In-flight calls keyed by Pi call ID, including overlapping tool runs.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub active_tools: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<CommitSummary>,
    #[serde(default)]
    pub usage: TokenUsage,
    /// Latest context estimate, not a sum of repeated model calls. Legacy
    /// checkpoints may instead contain only the last prompt's input tokens.
    #[serde(default)]
    pub context_tokens: usize,
    /// Largest context estimate seen in this Execution; it may exceed the
    /// current value after compaction or a context edit.
    #[serde(default)]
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
#[serde(rename_all = "camelCase")]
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
    #[serde(default)]
    pub session_context: BTreeMap<String, SessionContext>,
    /// Cumulative usage per Pi session. A follow-up, retry or Planner turn
    /// resumes its session file, so the session's tokens keep accumulating
    /// across Executions and turns instead of restarting on every attempt.
    #[serde(default)]
    pub session_usage: BTreeMap<String, TokenUsage>,
}

/// Context a Pi session held, in tokens, as the newest turn saw it.
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionContext {
    #[serde(default)]
    pub tokens: usize,
    #[serde(default)]
    pub peak: usize,
    /// Actual window recorded by Pi. Catalog estimates are display-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<usize>,
}

/// Scratch state shared by the full and incremental folds. The turn that
/// wins the context timestamp also owns its model, never the turn that set
/// the peak. Catalog data is not evidence and must not enter this fold.
#[derive(Clone, Debug, Default)]
pub struct MetricContextIndex {
    order: BTreeMap<String, (u64, usize)>,
    pub(crate) models_without_window: BTreeMap<String, String>,
}

impl MetricContextIndex {
    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        contexts: &mut BTreeMap<String, SessionContext>,
        session_id: &str,
        tokens: usize,
        peak: usize,
        snapshot: Option<&SessionContext>,
        stamp: (u64, usize),
        model: Option<&str>,
    ) {
        // Explicit unknown tokens (e.g. after compaction) supersede an old
        // count. A legacy turn with only a peak cannot replace the owner.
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
        match model.filter(|m| !m.is_empty() && entry.window.is_none()) {
            Some(model) => {
                if self.models_without_window.get(session_id).map(String::as_str) != Some(model) {
                    self.models_without_window.insert(session_id.to_owned(), model.to_owned());
                }
            }
            None => {
                self.models_without_window.remove(session_id);
            }
        }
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
    if value.get("type").and_then(|v| v.as_str()) != Some("pi_n_context_usage") {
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
    message: &serde_json::Value,
    usage: &TokenUsage,
    tokens: &mut usize,
    peak: &mut usize,
    snapshot: &mut Option<SessionContext>,
) {
    let stop = message.get("stopReason").and_then(|v| v.as_str());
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
    match value
        .get("type")
        .and_then(|kind| kind.as_str())
        .unwrap_or_default()
    {
        "pi_n_process_exited" => {
            metrics.active_tools.clear();
            if let Some(elapsed) = value.get("elapsedMs").and_then(|v| v.as_f64()) {
                metrics.duration_seconds += elapsed / 1000.0;
            }
        }
        "entry_appended" => {
            metrics.usage.accumulate_tool_usage(value);
        }
        "message_start" | "message_end" => {
            let Some(message) = value.get("message") else {
                return;
            };
            if message.get("role").and_then(|role| role.as_str()) != Some("assistant") {
                metrics.usage.accumulate_tool_usage(value);
                return;
            }
            if let Some(model) = message
                .get("model")
                .and_then(|model| model.as_str())
                .filter(|model| !model.is_empty())
            {
                let next = message
                    .get("provider")
                    .and_then(|provider| provider.as_str())
                    .filter(|provider| !provider.is_empty())
                    .map_or_else(
                        || model.to_string(),
                        |provider| format!("{provider}/{model}"),
                    );
                record_context_model(&mut metrics.model, &mut metrics.context_usage, next);
            }
            if let Some(level) = message
                .get("thinkingLevel")
                .and_then(|level| level.as_str())
                .filter(|level| !level.is_empty())
            {
                if let Some(observed) = observed_thinking {
                    *observed = Some(level.to_string());
                } else {
                    metrics.thinking_level = Some(level.to_string());
                }
            }
            if value.get("type").and_then(|kind| kind.as_str()) == Some("message_end") {
                metrics.assistant_messages += 1;
                if let Some(usage) = message.get("usage") {
                    let turn = TokenUsage::from_message_usage(usage);
                    record_assistant_context(
                        message,
                        &turn,
                        &mut metrics.context_tokens,
                        &mut metrics.context_peak,
                        &mut metrics.context_usage,
                    );
                    metrics.usage.accumulate(&turn);
                }
            }
        }
        "pi_n_context_usage" => {
            record_context_usage(
                value,
                &mut metrics.context_tokens,
                &mut metrics.context_peak,
                &mut metrics.context_usage,
            );
        }
        "model_change" => {
            if let Some(model) = value
                .get("modelId")
                .and_then(|model| model.as_str())
                .filter(|model| !model.is_empty())
            {
                let next = value
                    .get("provider")
                    .and_then(|provider| provider.as_str())
                    .filter(|provider| !provider.is_empty())
                    .map_or_else(
                        || model.to_string(),
                        |provider| format!("{provider}/{model}"),
                    );
                record_context_model(&mut metrics.model, &mut metrics.context_usage, next);
            }
        }
        "thinking_level_change" => {
            if let Some(level) = value
                .get("thinkingLevel")
                .and_then(|level| level.as_str())
                .filter(|level| !level.is_empty())
            {
                metrics.thinking_level = Some(level.to_string());
            }
        }
        "pi_n_git_commit" => {
            if let (Some(head), Some(subject)) = (value["head"].as_str(), value["subject"].as_str()) {
                metrics.commit = Some(CommitSummary {
                    head: head.to_owned(),
                    subject: subject.chars().take(160).collect(),
                });
            }
        }
        "tool_execution_start" => {
            metrics.tools += 1;
            if let Some(name) = value["toolName"].as_str() {
                let id = value["toolCallId"].as_str().unwrap_or(name);
                metrics.active_tools.insert(id.to_owned(), name.to_owned());
            }
        }
        "tool_execution_end" => {
            if let Some(id) = value["toolCallId"].as_str().or_else(|| value["toolName"].as_str()) {
                metrics.active_tools.remove(id);
            }
            if value["isError"] == true {
                metrics.tool_errors += 1;
            }
        }
        _ => {}
    }
}

pub fn parse_execution_metrics(
    output: &str,
    started_at: u64,
    completed_at: u64,
) -> ExecutionMetrics {
    let mut stream = MetricStream::default();
    for line in output.lines() { stream.line(line); }
    stream.finish("", started_at, completed_at)
}

/// Post-commit fold over a contiguous UTF-8 log prefix. The cursor is never
/// checkpointed: after a restart the store rebuilds it from bounded pages.
#[derive(Clone, Default)]
pub(crate) struct MetricStream {
    pub(crate) bytes: usize,
    pub(crate) partial: String,
    metrics: ExecutionMetrics,
    observed: Option<String>,
}

impl MetricStream {
    fn line(&mut self, line: &str) -> bool {
        let Some(value) = live_metric_event(line) else { return false };
        fold_execution_metric_event(&mut self.metrics, Some(&mut self.observed), &value);
        true
    }

    pub(crate) fn push(&mut self, mut text: &str) -> bool {
        self.bytes += text.len();
        let mut changed = false;
        if !self.partial.is_empty() {
            let Some((end, remaining)) = text.split_once('\n') else {
                self.partial.push_str(text);
                return false;
            };
            let mut line = std::mem::take(&mut self.partial);
            line.push_str(end);
            changed |= self.line(&line);
            text = remaining;
        }
        while let Some((line, remaining)) = text.split_once('\n') {
            changed |= self.line(line);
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

/// Recover a legacy checkpoint from a bounded log tail. Prefer Pi's projection;
/// older logs can only approximate it with the last successful provider total.
pub fn parse_context_from_tail(output: &str) -> Option<SessionContext> {
    for line in output.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[stderr]") {
            continue;
        }
        // A tail fragment may begin mid-record; unparsable lines are skipped.
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let mut tokens = 0;
        let mut peak = 0;
        let mut snapshot = None;
        if record_context_usage(&value, &mut tokens, &mut peak, &mut snapshot) {
            return snapshot;
        }
        if value.get("type").and_then(|value| value.as_str()) != Some("message_end") {
            continue;
        }
        let Some(msg) = value.get("message") else {
            continue;
        };
        if msg.get("role").and_then(|value| value.as_str()) != Some("assistant") {
            continue;
        }
        let Some(usage) = msg.get("usage") else {
            continue;
        };
        record_assistant_context(
            msg,
            &TokenUsage::from_message_usage(usage),
            &mut tokens,
            &mut peak,
            &mut snapshot,
        );
        if tokens > 0 {
            return Some(SessionContext {
                tokens,
                peak,
                window: None,
            });
        }
    }
    None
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
    /// Backfill the derived consumed-token counter on snapshots written before
    /// the field existed. This keeps the API and UI consistent without a
    /// database migration.
    pub(crate) fn backfill_consumed_tokens(&mut self) {
        for execution in self.executions.iter_mut().chain(self.mergers.iter_mut()) {
            if let Some(metrics) = &mut execution.metrics {
                metrics.usage.backfill_consumed_tokens();
            }
        }
        if let Some(planning) = &mut self.planning {
            for role in planning.roles.values_mut() {
                role.usage.backfill_consumed_tokens();
            }
        }
        for planning in self.planning_turns.values_mut() {
            for role in planning.roles.values_mut() {
                role.usage.backfill_consumed_tokens();
            }
        }
    }

    pub fn compute_run_metrics(&self) -> RunMetrics {
        self.fold_run_metrics(&mut MetricContextIndex::default())
    }

    pub(crate) fn rebuild_run_metrics(&mut self) {
        let mut index = MetricContextIndex::default();
        self.run_metrics = Some(self.fold_run_metrics(&mut index));
        self.metric_context_index = Some(index);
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

        let mut planning_turns: Vec<&PlanningSummary> = self.planning_turns.values().collect();
        if let Some(planning) = &self.planning {
            // Fall back to the displayed summary for snapshots that predate the
            // per-turn map. Once the map is populated it is authoritative.
            let missing_turn = if planning.planning_id.is_empty() {
                planning_turns.is_empty()
            } else {
                !self.planning_turns.contains_key(&planning.planning_id)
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
                        Some(metrics.model.as_str()),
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

        for (position, exec) in self.executions.iter().chain(&self.mergers).enumerate() {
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
                        metrics.model.as_deref(),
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
            consumed_tokens: a.effective_consumed_tokens().checked_sub(b.effective_consumed_tokens())?,
            warming: None,
        };
        // Zero has legacy backfill semantics in accumulate(), not delta semantics.
        if delta.effective_consumed_tokens() != delta.consumed_tokens { return None; }
        if !exec.session_id.is_empty() {
            // A new session can activate an existing warm charge. Let the full
            // fold classify it once rather than guessing its Planner ownership.
            self.session_usage.get_mut(&exec.session_id)?.accumulate(&delta);
            index.record(
                &mut self.session_context, &exec.session_id,
                new.context_tokens, new.context_peak, new.context_usage.as_ref(),
                (exec.completed_at.unwrap_or(exec.started_at), position + 1), new.model.as_deref(),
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

/// Record types the live metrics projection folds in. A line carrying none of
/// them cannot move usage, model/thinking or tool counters, so it can skip JSON
/// parsing even when it is a large tool payload.
const LIVE_METRIC_MARKERS: [&str; 9] = [
    "\"pi_n_process_exited\"",
    "\"pi_n_git_commit\"",
    "\"pi_n_context_usage\"",
    "\"message_start\"",
    "\"message_end\"",
    "\"model_change\"",
    "\"thinking_level_change\"",
    "\"tool_execution_start\"",
    "\"tool_execution_end\"",
];

fn live_metric_event(line: &str) -> Option<serde_json::Value> {
    let line = line.trim();
    if line.is_empty() || line.starts_with("[stderr]") {
        return None;
    }
    // Most appended entries are not charges. Avoid parsing large store writes
    // and never create empty metrics just because a stored value matched.
    let charge = line.contains("\"entry_appended\"")
        && line.contains("\"usage\"")
        && (line.contains("\"codemode\"") || line.contains("\"bash\"") || line.contains("\"nested\""));
    if !charge && !LIVE_METRIC_MARKERS.iter().any(|marker| line.contains(marker)) {
        return None;
    }
    let event: serde_json::Value = serde_json::from_str(line).ok()?;
    if event["type"] == "entry_appended" && TokenUsage::tool_usage(&event).is_none() {
        return None;
    }
    Some(event)
}

/// Fold one streamed chunk into the running attempt's metrics.
///
/// Pi reports usage on `message_end`; folding those records as they arrive
/// lets session details show live totals. Used for detached projections or
/// after a missing cursor; terminal metrics always require a complete prefix.
pub(crate) fn accumulate_live_metrics(execution: &mut Execution, text: &str) -> bool {
    let mut before: Option<Option<ExecutionMetrics>> = None;
    for line in text.lines() {
        let Some(value) = live_metric_event(line) else { continue };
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
    output.lines().take(16).find_map(|line| {
        if !line.contains("pi_n_process_started") && !line.contains("pi_n_session_resumed") { return None; }
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        match value["type"].as_str()? {
            "pi_n_process_started" | "pi_n_session_resumed" => value["pid"].as_u64(),
            _ => None,
        }
    })
}
