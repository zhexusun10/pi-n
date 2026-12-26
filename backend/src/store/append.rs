//! Commit logs, business events and any observer messages before changing
//! projections or cache cursors.
use super::*;

/// Selecting a newly created Run and recording its receipt are part of the
/// same logical commit. A fork, by contrast, leaves the selection unchanged.
#[derive(Default)]
pub(crate) struct CommitOptions<'a> {
    pub(crate) receipt: Option<&'a CommandReceipt>,
    pub(crate) select_run: bool,
}

struct PendingChange {
    event: Event,
    output_bytes: usize,
}

impl Store {
    pub(super) fn append_events(
        &self,
        state: &mut Snapshot,
        kinds: Vec<EventKind>,
    ) -> Result<bool, String> {
        self.commit_events(state, kinds, publish)
    }

    pub(crate) fn commit_events(
        &self,
        state: &mut Snapshot,
        kinds: Vec<EventKind>,
        observe: impl FnMut(CommittedEvent<'_>),
    ) -> Result<bool, String> {
        self.commit_command(state, kinds, observe, CommitOptions::default())
    }

    pub(crate) fn commit_command(
        &self,
        state: &mut Snapshot,
        kinds: Vec<EventKind>,
        mut observe: impl FnMut(CommittedEvent<'_>),
        options: CommitOptions<'_>,
    ) -> Result<bool, String> {
        if kinds
            .iter()
            .all(|kind| matches!(kind, EventKind::Output { .. }))
        {
            if options.receipt.is_some() || options.select_run {
                return Err("A command receipt requires a business event".into());
            }
            return self.append_logs(state, kinds, observe);
        }
        // Inline imports could replace already committed logs. All output must
        // pass through the append-only output channel, including mixed batches.
        for kind in &kinds {
            kind.validate_current_format()?;
            match kind {
                EventKind::Finished { output, .. } if !output.is_empty() => {
                    return Err(
                        "Inline execution transcripts are unsupported; append output first".into(),
                    );
                }
                EventKind::Started { execution, .. } | EventKind::MergerStarted { execution }
                    if !execution.output.is_empty() =>
                {
                    return Err("Executions must start without inline output".into());
                }
                _ => {}
            }
        }
        let messages = match &self.producer {
            Some(producer) => producer.prepare(state, &kinds)?,
            None => Vec::new(),
        };
        let count = kinds.len();
        let mut changes = Vec::with_capacity(count);
        let mut offsets = HashMap::new();
        // Keep the common single-event JSON encode out of the global writer
        // section. Don't stage an entire batch of potentially large payloads.
        let mut prepared = match kinds.as_slice() {
            [EventKind::ConversationBranched { .. }] => None, // ordinal assigned in transaction
            [kind] => Some(images::encode(kind)?),
            _ => None,
        };
        let mut insert = self.connection.prepare_cached(
            "INSERT INTO events(run_id,timestamp,payload,planning_id,nested_planning_id,kind,execution_id) VALUES(?1,?2,?3,?4,?5,?6,?7)"
        ).map_err(|e| e.to_string())?;
        let mut trace = WriteTrace::start();
        {
            let _guard = store_write_guard()?;
            trace.acquired();
            self.ensure_not_deleted(&state.run_id)?;
            let tx = self
                .connection
                .unchecked_transaction()
                .map_err(|e| e.to_string())?;
            for mut kind in kinds {
                // Allocate inside the same write transaction as the new Run. Two
                // windows can branch the same parent through different children.
                if let EventKind::ConversationBranched { lineage, .. } = &mut kind {
                    let point = lineage.last_mut().ok_or("Missing branch point")?;
                    point.ordinal = tx.query_row(
                        "SELECT COALESCE(MAX(json_extract(payload, '$.lineage[#-1].ordinal')), 1) + 1
                         FROM events WHERE kind = 'conversation_branched'
                         AND json_extract(payload, '$.lineage[#-1].parent') = ?1",
                        [&point.parent], |row| row.get(0),
                    ).map_err(|error| error.to_string())?;
                }
                let timestamp = now();
                if let EventKind::Output { execution_id, text } = &kind {
                    let offset = match offsets
                        .get(execution_id)
                        .copied()
                        .or_else(|| self.execution_offsets.borrow().get(execution_id).copied())
                    {
                        Some(offset) => offset,
                        None => self.log_bytes(&state.run_id, execution_id)?,
                    };
                    logs::append_chunks(&tx, &state.run_id, execution_id, offset, text)?;
                    offsets.insert(execution_id.clone(), offset + text.len());
                    changes.push(PendingChange {
                        output_bytes: offset + text.len(),
                        event: Event {
                            sequence: 0,
                            timestamp,
                            kind,
                        },
                    });
                    continue;
                }
                let (payload, blobs) = match prepared.take() {
                    Some(encoded) => encoded,
                    None => images::encode(&kind)?,
                };
                blobs.persist(&tx, &state.run_id).map_err(|e| e.to_string())?;
                let (direct, nested) = created_planning_ids(&kind);
                insert.execute(
                    params![state.run_id, timestamp, payload, direct, nested, event_kind_name(&kind), event_execution_id(&kind)],
                ).map_err(|e| e.to_string())?;
                // The durable receipt replaces the external handoff atomically.
                // A failed event batch must retain the original Pi evidence.
                if let EventKind::QueueWithdrawalRecorded { request_id, .. } = &kind {
                    tx.execute(
                        "DELETE FROM pending_queue_withdrawals WHERE run_id=?1 AND request_id=?2",
                        params![state.run_id, request_id],
                    ).map_err(|e| e.to_string())?;
                }
                changes.push(PendingChange {
                    event: Event {
                        sequence: tx.last_insert_rowid(),
                        timestamp,
                        kind,
                    },
                    output_bytes: 0,
                });
            }
            for message in &messages {
                let source = changes
                    .get(message.index)
                    .filter(|change| change.event.sequence > 0)
                    .ok_or("Outbox message has no durable source event")?;
                message.insert(&tx, &state.run_id, source.event.sequence)?;
            }
            if options.select_run {
                tx.execute(
                    "INSERT INTO workspace_selection(id,run_id) VALUES(1,?1)
                     ON CONFLICT(id) DO UPDATE SET run_id=excluded.run_id",
                    [&state.run_id],
                ).map_err(|e| e.to_string())?;
            }
            if let Some(receipt) = options.receipt {
                receipt.insert(&tx, &state.run_id)?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        trace.finish("events", count);
        drop(insert);
        // No projection or cache mutation precedes the durable commit, and
        // derived projection/file-change/metrics work never holds STORE_WRITE_LOCK.
        if let Some(producer) = &self.producer {
            for message in messages {
                producer.committed(message.topic);
            }
        }
        self.execution_offsets.borrow_mut().extend(offsets);
        let mut terminal = false;
        let mut metrics_changed = false;
        let root = self
            .connection
            .path()
            .and_then(|path| Path::new(path).parent());
        for PendingChange {
            event,
            output_bytes,
        } in changes
        {
            if let EventKind::Output { execution_id, text } = &event.kind {
                metrics_changed |=
                    logs::apply_output(self, state, execution_id, text, output_bytes, &mut observe);
                continue;
            }
            crate::model::apply_without_metrics(state, &event);
            observe(CommittedEvent::Projected {
                state,
                event: &event,
                root,
            });
            if matches!(
                event.kind,
                EventKind::Finished { .. }
                    | EventKind::Failed { .. }
                    | EventKind::MergerFinished { .. }
                    | EventKind::MergerFailed { .. }
            ) {
                terminal = true;
                if let Some(id) = event_execution_id(&event.kind) {
                    self.forget_log_cursor(id);
                }
            }
        }
        // Output-only batches returned above.
        state.rebuild_run_metrics();
        if terminal {
            self.appended_since_checkpoint.set(0);
            self.save_checkpoint(state, true);
        } else {
            self.note_appended(state, count, true);
        }
        Ok(metrics_changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn committed_observer_sees_each_mixed_projection_only_after_the_whole_transaction() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        let reader = Store::open_reader(&path).unwrap();
        let mut state = Snapshot {
            run_id: "run".into(),
            nodes: [("task".into(), Default::default())].into_iter().collect(),
            ..Default::default()
        };
        let batch = || {
            vec![
                EventKind::Started {
                    execution: serde_json::from_value(serde_json::json!({
                        "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
                        "startedAt":1, "worktree":"", "before":"", "status":"running"
                    }))
                    .unwrap(),
                    message_sequences: None,
                    fresh_restart: false,
                },
                EventKind::Output {
                    execution_id: "exec".into(),
                    text: "abc".into(),
                },
                EventKind::Finished {
                    execution_id: "exec".into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 3,
                    metrics: None,
                },
            ]
        };
        store
            .connection
            .execute_batch(
                "CREATE TEMP TRIGGER reject_finish BEFORE INSERT ON events
            WHEN NEW.kind='finished' BEGIN SELECT RAISE(ABORT,'reject finish'); END;",
            )
            .unwrap();
        assert!(store
            .commit_events(&mut state, batch(), |_| panic!("rolled back"))
            .is_err());
        assert!(state.executions.is_empty());
        assert_eq!(reader.log_bytes("run", "exec").unwrap(), 0);
        store
            .connection
            .execute_batch("DROP TRIGGER reject_finish")
            .unwrap();
        let mut observed = Vec::new();
        store
            .commit_events(&mut state, batch(), |change| {
                // Even the first callback sees the final durable sequence on another
                // connection, but its borrowed execution has not yet been settled.
                let (sequence, _) = reader.run_event_revision("run").unwrap().unwrap();
                assert_eq!(sequence, 2);
                assert_eq!(reader.log_bytes("run", "exec").unwrap(), 3);
                let (step, exec) = match change {
                    CommittedEvent::Projected { state, event, .. } => {
                        (event_kind_name(&event.kind), &state.executions[0])
                    }
                    CommittedEvent::Output { execution, .. } => ("output", execution),
                    _ => unreachable!(),
                };
                observed.push((step, exec.status.clone(), exec.output_bytes));
            })
            .unwrap();
        assert_eq!(
            observed,
            [
                ("started", "running".into(), 0),
                ("output", "running".into(), 3),
                ("finished", "completed".into(), 3),
            ]
        );
    }
}
