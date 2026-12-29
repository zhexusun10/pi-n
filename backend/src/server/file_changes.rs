//! On-demand projections for the Changes panel.

mod cache;

use super::{argument, ApiError, ApiResult, Service};
use crate::{
    file_changes as changes,
    model::{CompileState, Execution, RunData, Snapshot},
    store::Store,
};
use cache::{Projection, RunRevision, Scope, Version};
use std::{path::Path, sync::Arc};

const MAX_FILE_CHANGES_PAGE_LIMIT: usize = 500;

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileChangesPage<'a> {
    run_id: &'a str,
    execution_id: Option<&'a str>,
    execution_ids: Option<Vec<String>>,
    offset: usize,
    limit: usize,
    order_version: &'a str,
    summary: changes::FileChangeSummary,
}

pub(super) fn get_file_changes(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    let requested_run = body
        .get("runId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let execution_id = body
        .get("executionId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty());
    let execution_ids: Option<Vec<String>> = argument(body, "executionIds")?;
    if execution_id.is_some() && execution_ids.is_some() {
        return Err("Specify executionId or executionIds, not both".into());
    }
    let number = |key| {
        body.get(key)
            .filter(|value| !value.is_null())
            .map(|_| argument::<usize>(body, key))
            .transpose()
    };
    let offset = number("offset")?.unwrap_or(0);
    let limit = number("limit")?
        .unwrap_or(changes::MAX_DISPLAYED_FILE_CHANGES)
        .clamp(1, MAX_FILE_CHANGES_PAGE_LIMIT);
    let mut executions = execution_ids
        .clone()
        .or_else(|| execution_id.map(|id| vec![id.to_owned()]));
    if let Some(ids) = &mut executions {
        ids.sort_unstable();
        ids.dedup();
    }

    let (root, run, live_version) = match super::run_queries::historical_root(service, requested_run)? {
        Some(root) => (root, requested_run.to_owned(), None),
        None => with_runtime(service, |runtime| {
            let run = if requested_run.is_empty() {
                &runtime.state.run_id
            } else {
                requested_run
            };
            let version = (run == runtime.state.run_id)
                .then(|| RunRevision::Live(runtime.file_changes_version()));
            Ok((runtime.root.clone(), run.to_owned(), version))
        })?,
    };
    let scope = Scope { root, run, executions };
    let reader = live_version
        .is_none()
        .then(|| super::history_reader(&scope.root))
        .transpose().map_err(ApiError::internal)?;
    let version = match live_version {
        Some(version) => version,
        None => {
            let reader = reader.as_ref().expect("history reader");
            let (sequence, repairs) = super::run_queries::revision(reader, &scope.run)?;
            RunRevision::Historical { generation: reader.generation(), sequence, repairs }
        }
    };
    let projection = cache::get_or_build(
        &scope,
        || Version {
            run: version,
            evidence: changes::query_revision(&scope.run),
        },
        |_| {
            let (state, fence) = if let Some(reader) = &reader {
                let state = super::run_queries::projection(service, reader, &scope.run)?;
                let fence = changes::capture_warm_fence(&state, scope.executions.as_deref())?;
                (summary_state(&state), fence)
            } else {
                with_runtime(service, |runtime| {
                    if runtime.state.run_id != scope.run {
                        return Err(ApiError::conflict("Run changed while reading file changes"));
                    }
                    let fence = changes::capture_warm_fence(&runtime.state, scope.executions.as_deref())?;
                    Ok((summary_state(&runtime.state), fence))
                })?
            };
            let reader = match &reader {
                Some(reader) => reader,
                None => &super::history_reader(&scope.root).map_err(ApiError::internal)?,
            };
            build_projection(&scope, state, &fence, reader)
        },
    )?;

    serde_json::to_value(FileChangesPage {
        run_id: &scope.run,
        execution_id,
        execution_ids,
        offset,
        limit,
        order_version: &projection.order,
        summary: projection.page(offset, limit),
    }).map_err(ApiError::internal)
}

fn with_runtime<T>(
    service: &Service,
    f: impl FnOnce(&crate::runtime::Runtime) -> ApiResult<T>,
) -> ApiResult<T> {
    let runtime = service.runtime.lock()?;
    #[cfg(test)]
    let acquired = std::time::Instant::now();
    let result = f(&runtime);
    drop(runtime);
    #[cfg(test)]
    bench::record_runtime_hold(acquired.elapsed());
    result
}

#[cfg(test)]
mod bench;

fn summary_state(state: &Snapshot) -> Snapshot {
    Snapshot {
        mode: match &state.mode {
            RunData::Direct(direct) => RunData::Direct(direct.clone()),
            RunData::Empty => RunData::Empty,
            RunData::Compile(graph) => CompileState {
                config: graph.config.clone(),
                base: graph.base.clone(),
                latest_source_base: graph.latest_source_base.clone(),
                publication: graph.publication.clone(),
                mergers: graph.mergers.iter().map(Execution::clone_without_output).collect(),
                ..Default::default()
            }.into(),
        },
        run_id: state.run_id.clone(),
        lifecycle: state.lifecycle,
        superseded_execution_ids: state.superseded_execution_ids.clone(),
        executions: state
            .executions
            .iter()
            .map(Execution::clone_without_output)
            .collect(),
        ..Snapshot::default()
    }
}

fn build_projection(
    scope: &Scope,
    state: Snapshot,
    fence: &changes::WarmFence,
    reader: &Store,
) -> ApiResult<Projection> {
    changes::warm_scoped_changes(
        &state,
        reader,
        Some(&scope.root),
        scope.executions.as_deref(),
        fence,
    ).map_err(ApiError::internal)?;

    let summary = if let Some(ids) = &scope.executions {
        let selected = fence.history.select(state.attempts(), Some(ids));
        let parts = selected.iter().map(|exec| {
            let cached =
                changes::get_cached_execution_changes(&state.run_id, exec).unwrap_or_default();
            if exec.status == "running" && !exec.before.is_empty() && !exec.worktree.is_empty() {
                if let Some(live_git) = changes::compute_git_changes(
                    Path::new(&exec.worktree),
                    &exec.before,
                    None,
                    Some(&exec.actor()),
                    &exec.id,
                ) {
                    return changes::merge_summaries([cached, live_git], true);
                }
            }
            cached
        });
        changes::merge_summaries(parts, selected.iter().any(|exec| exec.status == "running"))
    } else {
        fence.run_changes(&state, &scope.root, reader).unwrap_or_default()
    };
    let verified = changes::verify_snapshot_changes(summary, &state);
    Ok(Projection::new(changes::filter_display_ignored(verified, &state), state))
}
