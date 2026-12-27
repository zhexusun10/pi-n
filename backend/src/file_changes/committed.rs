//! Track writers and evidence at the exact projection point of each commit.
use super::*;
use crate::{committed::CommittedEvent, model::EventKind};

pub(crate) fn on_committed(event: CommittedEvent<'_>, baselines: Option<&mut DeferredBaselines>) {
    let (state, event, data_root) = match event {
        CommittedEvent::Deleted(run) => return invalidate_run(run),
        CommittedEvent::Batch {
            run,
            root,
            events,
            deferred,
        } => {
            // Publish cache evidence immediately. The online worker flushes
            // the derived sidecar after releasing the projection mutex.
            if events.iter().any(|event| {
                matches!(
                    event.kind,
                    EventKind::Finished { .. }
                        | EventKind::Failed {
                            execution_id: Some(_),
                            ..
                        }
                        | EventKind::MergerFinished { .. }
                        | EventKind::MergerFailed { .. }
                        | EventKind::PublicationCompleted { .. }
                )
            }) {
                if let Some(deferred) = deferred {
                    deferred.request(root, run);
                } else if let Err(error) = persist_run(root, run) {
                    eprintln!("[Pi^n] Cannot persist file-change summary: {error}");
                }
            }
            return;
        }
        CommittedEvent::Output {
            run,
            execution,
            repository,
            text,
        } => {
            let running = execution.status == "running";
            if text.contains("\"tool") || text.contains("\"pi_n_process")
                || text.contains(crate::transcript::FINAL_RESPONSE_MARKER)
            {
                update_from_log_chunk(
                    run,
                    &execution.id,
                    &execution.node,
                    &execution.worktree,
                    repository,
                    text,
                    running,
                );
            } else {
                note_read_only_log_append(run, &execution.id, execution.output_bytes, running);
            }
            return;
        }
        CommittedEvent::Projected { state, event, root } => (state, event, root),
    };
    let run = &state.run_id;
    let repository = state
        .config
        .as_ref()
        .map_or("", |config| config.repository.as_str());
    match &event.kind {
        EventKind::PlanningStarted { planning, .. }
        | EventKind::PlannerReviewStarted { planning }
        | EventKind::PlannerWorkspaceSelected { planning } => {
            let root = planning
                .worktree
                .as_deref()
                .filter(|path| !path.is_empty())
                .or_else(|| {
                    planning
                        .repository
                        .as_deref()
                        .filter(|path| !path.is_empty())
                })
                .unwrap_or(repository);
            record_planning_writer_start(run, &planning.planning_id, root, data_root);
        }
        EventKind::PlanningFailed { planning }
        | EventKind::PlannerTurnAborted { planning }
        | EventKind::PlannerReviewFinished { planning, .. } => {
            record_planning_writer_end(run, &planning.planning_id);
        }
        EventKind::Created { .. } | EventKind::GraphRevised { .. } => clear_planning_writers(run),
        EventKind::PublicationStarted {
            repository: target, ..
        } => {
            let root = if target.is_empty() {
                repository
            } else {
                target
            };
            record_publication_writer_start(run, root, data_root);
        }
        EventKind::PublicationCompleted { .. } | EventKind::PublicationFailed { .. } => {
            record_publication_writer_end(run);
        }
        EventKind::MergerStarted { execution } => {
            record_execution_writer_start(run, execution, repository, data_root);
        }
        EventKind::Started { execution, .. } => {
            let exclusive = record_execution_writer_start(run, execution, repository, data_root);
            // Acquire ownership now. Only the expensive observations move to
            // the worker, before its first mutation.
            let baseline = ExecutionBaseline {
                direct: exclusive && !state.execution_in_source(execution),
            };
            if let Some(deferred) = baselines {
                deferred.insert(execution.id.clone(), baseline);
            } else {
                baseline.capture(run, execution, repository, data_root);
            }
        }
        EventKind::Finished {
            execution_id: id, ..
        }
        | EventKind::Failed {
            execution_id: Some(id),
            ..
        }
        | EventKind::MergerFinished {
            execution_id: id, ..
        }
        | EventKind::MergerFailed {
            execution_id: id, ..
        } => {
            if let Some(exec) = state
                .executions
                .iter()
                .chain(&state.mergers)
                .find(|e| e.id == *id)
            {
                settle_execution(run, exec, repository);
            } else {
                record_execution_writer_end(run, id);
            }
        }
        _ => {}
    }
}
