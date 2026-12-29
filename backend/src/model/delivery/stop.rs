//! Metadata and the recovery command must agree on the interrupted writer.
//! Index only the requested attempts, in the existing ordered event pass.
use super::{Event, EventKind, WithdrawalScope, Writer};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Stops<'a>(HashMap<&'a str, Evidence<'a>>);

#[derive(Default)]
struct Evidence<'a> {
    start: Option<(i64, &'a super::Execution)>,
    stop: Option<i64>,
    terminal: Option<(i64, usize)>,
    claim: Option<&'a str>,
    invalid: bool,
}

pub(super) struct Interrupted<'a> {
    pub started: i64,
    pub stopped: i64,
    pub terminal: Option<(i64, usize)>,
    pub claim: Option<&'a str>,
}

impl<'a> Stops<'a> {
    pub fn new(ids: impl Iterator<Item = &'a str>) -> Self {
        Self(ids.map(|id| (id, Evidence::default())).collect())
    }

    pub fn read(&mut self, event: &'a Event) {
        if self.0.is_empty() { return; }
        use EventKind::*;
        let sequence = event.sequence;
        match &event.kind {
            Started { execution, .. } | MergerStarted { execution } => {
                let Some(row) = self.0.get_mut(execution.id.as_str()) else { return };
                let merger = matches!(event.kind, MergerStarted { .. });
                row.invalid |= execution.status != "running"
                    || merger != execution.merger_target.is_some()
                    || row.start.replace((sequence, execution)).is_some();
            }
            ExecutionStopRequested { execution_ids } => {
                for id in execution_ids {
                    if let Some(row) = self.0.get_mut(id.as_str()) {
                        row.invalid |= row.start.is_none() || row.terminal.is_some();
                        row.stop.get_or_insert(sequence);
                    }
                }
            }
            Failed { execution_id: Some(id), error, output_bytes, .. }
            | MergerFailed { execution_id: id, error, output_bytes, .. } => {
                let Some(row) = self.0.get_mut(id.as_str()) else { return };
                let Some((_, start)) = row.start else { row.invalid = true; return };
                row.invalid |= !error.user_interrupted() || row.stop.is_none()
                    || start.merger_target.is_some() != matches!(event.kind, MergerFailed { .. })
                    || matches!(&event.kind, Failed { node: name, .. } if name != &start.node)
                    || row.terminal.replace((sequence, *output_bytes)).is_some();
            }
            Finished { execution_id, .. } | MergerFinished { execution_id, .. } => {
                if let Some(row) = self.0.get_mut(execution_id.as_str()) { row.invalid = true; }
            }
            QueueWithdrawalRecorded {
                node, request_id, scope: WithdrawalScope::RecoverStopped { execution_id }, ..
            } => {
                let Some(row) = self.0.get_mut(execution_id.as_str()) else { return };
                row.invalid |= row.terminal.is_none() || row.start.map(|s| s.1.node.as_str()) != node.as_deref()
                    || row.claim.replace(request_id).is_some();
            }
            _ => {}
        }
    }

    pub fn interrupted(&self, writer: Writer<'_>) -> Option<Interrupted<'a>> {
        let execution = writer.execution;
        let row = self.0.get(execution.id.as_str())?;
        let (started, start) = row.start?;
        let stopped = row.stop?;
        if row.invalid || !writer.stopped || writer.merger != start.merger_target.is_some()
            || execution.actor() != start.actor() || started >= stopped
        {
            return None;
        }
        match (execution.status.as_str(), row.terminal) {
            ("running", None) => {}
            ("failed", Some((end, bytes))) if end > stopped && bytes == execution.output_bytes => {}
            _ => return None,
        }
        Some(Interrupted { started, stopped, terminal: row.terminal, claim: row.claim })
    }
}
