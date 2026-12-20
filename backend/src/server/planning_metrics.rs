//! Fold streamed and persisted Planner metrics.
use super::*;

/// Fold one streamed role line into a Planner metrics accumulator.
///
/// Returns whether the line moved a counter the live session panel reads, so
/// callers can publish a progress update at assistant-message boundaries
/// instead of on every timestamped delta. Tool counts are folded but do not
/// publish on their own: the live session panel never shows them, so a durable
/// record would only bloat the log. `parse_planning_role_metrics` replays a
/// whole log through the same fold, so the live and final views agree.
pub(super) fn accumulate_planning_role_line(metrics: &mut PlanningRoleMetrics, line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with("[stderr]") {
        return false;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return false;
    };
    accumulate_planning_role_value(metrics, &value)
}

pub(super) fn accumulate_planning_role_value(
    metrics: &mut PlanningRoleMetrics,
    value: &serde_json::Value,
) -> bool {
    if let Some(ts) = value
        .get("piNReceivedAt")
        .or_else(|| value.get("timestamp"))
    {
        let ts_str = if let Some(s) = ts.as_str() {
            s.to_string()
        } else if let Some(n) = ts.as_u64() {
            format!("{n}")
        } else {
            String::new()
        };
        if !ts_str.is_empty() {
            if metrics.session_start.is_none() {
                metrics.session_start = Some(ts_str.clone());
            }
            metrics.last_event = Some(ts_str);
        }
    }
    match value
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
    {
        "pi_n_process_exited" => {
            if let Some(elapsed) = value.get("elapsedMs").and_then(|v| v.as_f64()) {
                metrics.duration_seconds += elapsed / 1000.0;
            }
            false
        }
        // Every role process reports the Pi session it appends to, so a
        // resumed Planner turn stays in the same session bucket.
        "pi_n_process_started" => {
            if let Some(id) = value
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty())
            {
                metrics.session_id = Some(id.to_string());
                return true;
            }
            false
        }
        "entry_appended" => metrics.usage.accumulate_tool_usage(value),
        "message_end" => {
            if let Some(msg) = value.get("message") {
                if msg.get("role").and_then(|r| r.as_str()) == Some("assistant") {
                    if let Some(id) = msg
                        .get("model")
                        .and_then(|v| v.as_str())
                        .filter(|id| !id.is_empty())
                    {
                        let next = msg
                            .get("provider")
                            .and_then(|v| v.as_str())
                            .filter(|v| !v.is_empty())
                            .map_or_else(|| id.to_string(), |provider| format!("{provider}/{id}"));
                        let mut model = (!metrics.model.is_empty()).then(|| metrics.model.clone());
                        crate::model::record_context_model(
                            &mut model,
                            &mut metrics.context_usage,
                            next,
                        );
                        metrics.model = model.unwrap_or_default();
                    }
                    metrics.assistant_messages += 1;
                    if let Some(u) = msg.get("usage") {
                        let message = TokenUsage::from_message_usage(u);
                        crate::model::record_assistant_context(
                            msg,
                            &message,
                            &mut metrics.context_tokens,
                            &mut metrics.context_peak,
                            &mut metrics.context_usage,
                        );
                        metrics.usage.accumulate(&message);
                    }
                    return true;
                }
            }
            metrics.usage.accumulate_tool_usage(value)
        }
        "pi_n_context_usage" => crate::model::record_context_usage(
            &value,
            &mut metrics.context_tokens,
            &mut metrics.context_peak,
            &mut metrics.context_usage,
        ),
        "tool_execution_start" => {
            metrics.tools += 1;
            false
        }
        "tool_execution_end" => {
            if value
                .get("isError")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                metrics.tool_errors += 1;
            }
            false
        }
        _ => false,
    }
}

pub(super) fn finalize_planning_role_metrics(metrics: &mut PlanningRoleMetrics) {
    if metrics.duration_seconds == 0.0 {
        if let (Some(start), Some(end)) = (
            metrics
                .session_start
                .as_deref()
                .and_then(|s| s.parse::<u64>().ok()),
            metrics
                .last_event
                .as_deref()
                .and_then(|s| s.parse::<u64>().ok()),
        ) {
            metrics.duration_seconds = end.saturating_sub(start) as f64 / 1000.0;
        }
    }
}

pub fn parse_planning_role_metrics(model: &str, log: &str) -> PlanningRoleMetrics {
    let mut metrics = PlanningRoleMetrics {
        model: model.to_string(),
        ..Default::default()
    };
    for line in log.lines() {
        accumulate_planning_role_line(&mut metrics, line);
    }
    finalize_planning_role_metrics(&mut metrics);
    metrics
}
