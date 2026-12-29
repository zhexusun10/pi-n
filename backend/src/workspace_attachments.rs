//! External attachment upload/deletion endpoints.
//! Attachments are persisted immutably under Pi^n's data directory
//! (`<data_root>/attachment-inputs/`) and exposed read-only to sandboxed
//! executions — they are never written into the user's project directory or
//! any private Run worktree.
use super::{argument, decode_base64, resolve_repo_path, same_repository_binding, ApiError, ApiResult, Service};
use crate::{attachment_inputs, cleanup::Target, runtime::Runtime};
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

fn filename(raw: &str) -> Result<&str, String> {
    let name = raw.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    if !attachment_inputs::valid_name(name) {
        return Err("Invalid attachment filename".into());
    }
    Ok(name)
}

fn validate_target(
    runtime: &Runtime,
    repository: &PathBuf,
    id: &str,
    body: &serde_json::Value,
) -> ApiResult<()> {
    if id != runtime.state.run_id {
        return Err(ApiError::conflict("Run changed while preparing an attachment"));
    }
    let binding = runtime.state.repository().ok_or("Missing Run repository")?;
    if !same_repository_binding(binding, &repository.to_string_lossy()) {
        return Err(ApiError::conflict("Attachment repository does not match the selected Run"));
    }
    // The command grammar makes these selectors exclusive. A Merger
    // attempt never authorizes an attachment for a task with the same name.
    let state = &runtime.state;
    if let Some(name) = body["node"].as_str() {
        if !state.nodes.contains_key(name) {
            return Err(ApiError::missing("Attachment node not found in this Run"));
        }
        if state.latest_attempt(name).is_none() {
            return Err(ApiError::conflict("Node workspace is not ready for attachments"));
        }
    } else if let Some(merger) = body["mergerId"].as_str() {
        if !state.mode.compile_view().mergers.iter().any(|attempt| attempt.id == merger) {
            return Err(ApiError::missing("Merger workspace not found in this Run"));
        }
    }
    Ok(())
}

pub(super) fn write_workspace_attachment(
    service: &Arc<Service>,
    body: serde_json::Value,
) -> ApiResult<serde_json::Value> {
    let repository = resolve_repo_path(service, argument(&body, "repository")?);
    let run_id: Option<String> = argument(&body, "runId")?;
    let raw: String = argument(&body, "filename")?;
    let name = filename(&raw)?;
    let content: String = argument(&body, "content")?;
    let data = if content
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:"))
    {
        let (header, data) = content
            .split_once(',')
            .ok_or("Invalid base64 attachment content")?;
        if !header
            .rsplit_once(';')
            .is_some_and(|(_, encoding)| encoding.eq_ignore_ascii_case("base64"))
        {
            return Err("Invalid base64 attachment content".into());
        }
        data
    } else {
        content.as_str()
    };
    let bytes = decode_base64(data).ok_or("Invalid base64 attachment content")?;
    // The optional client UUID is an idempotency key for safe retries.
    let id = argument::<Option<String>>(&body, "attachmentId")?
        .map(|id| Uuid::parse_str(&id).map_err(|_| "Invalid attachment ID"))
        .transpose()?
        .unwrap_or_else(Uuid::new_v4)
        .to_string();
    let root = {
        let runtime = service.runtime.lock()?;
        if let Some(run) = run_id.as_deref() {
            validate_target(&runtime, &repository, run, &body)?;
            runtime.store.remember_cleanup_targets(
                run,
                &[Target::data(attachment_inputs::BUCKET, run)]
                    .into_iter()
                    .collect(),
            ).map_err(ApiError::internal)?;
        } else if !repository.is_dir() {
            return Err("Attachment workspace directory is unavailable".into());
        }
        runtime.root.clone()
    };
    let stored = attachment_inputs::store(&root, run_id.as_deref(), &id, name, &bytes)?;
    Ok(serde_json::json!({
        "name": name,
        "path": attachment_inputs::display_path(&stored),
        "size": bytes.len(),
        "external": true,
    }))
}

pub(super) fn delete_workspace_attachment(
    service: &Arc<Service>,
    body: serde_json::Value,
) -> ApiResult<serde_json::Value> {
    let repository = resolve_repo_path(service, argument(&body, "repository")?);
    let run_id: Option<String> = argument(&body, "runId")?;
    let target: String = argument(&body, "filename")?;
    let root = {
        let runtime = service.runtime.lock()?;
        if let Some(id) = run_id.as_deref() {
            validate_target(&runtime, &repository, id, &body)?;
        }
        runtime.root.clone()
    };
    let removed = attachment_inputs::remove(&root, run_id.as_deref(), &target)?;
    Ok(serde_json::json!({ "success": true, "name": removed }))
}

#[cfg(test)]
#[path = "workspace_attachment_tests.rs"]
mod tests;
