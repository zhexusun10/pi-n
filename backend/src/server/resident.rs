//! Resident process inspection and explicit release handlers.

use crate::engine::{
    release_resident_processes as engine_release_resident_processes,
    resident_process_status as engine_resident_process_status, ResidentProcessStatus,
    ResidentReleaseResult, ResidentReleaseScope,
};

pub(super) fn get_resident_processes() -> ResidentProcessStatus {
    engine_resident_process_status()
}

pub(super) fn release_resident_processes(
    body: &serde_json::Value,
) -> Result<ResidentReleaseResult, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Release {
        run_id: Option<String>,
        scope: Option<ResidentReleaseScope>,
    }
    let Release { run_id, scope } = super::commands::decode_request(body)?;
    if run_id.as_deref().is_some_and(|id| id.trim().is_empty()) {
        return Err("Invalid resident Run identity".into());
    }
    Ok(engine_release_resident_processes(
        run_id.as_deref(),
        scope.unwrap_or(ResidentReleaseScope::All),
    ))
}
