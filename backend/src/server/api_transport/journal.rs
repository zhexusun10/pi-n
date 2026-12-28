//! Read-only recovery across backend epochs. An old token is never admitted
//! for execution, even when its terminal result is still recoverable.
use super::*;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::path::Path;

// Only identity, action type and observed cursor survive a lost response.
// The action's body cannot be reconstructed or resubmitted here.
#[derive(Serialize, Deserialize)]
pub(in crate::server) enum ExternalEffect {
    DeliverInput,
    StopPlanner,
    StopMerger,
    ResolveWorkspace,
    EditSession,
}

// Explicit allowlist: no fingerprint, request body, raw response, client
// request ID, or diagnostic text (which can contain prompts and secrets).
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
enum Evidence {
    // A process-side operation may have been issued. It is never safe to
    // retry automatically, or to present this as a successful command.
    Intent {
        run: Uuid,
        effect: ExternalEffect,
        cursor: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        planning: Option<Uuid>,
    },
    Admitted {
        run: Uuid,
        planning: Uuid,
    },
    Finished {
        status: u16,
        run: Option<Uuid>,
        planning: Option<Uuid>,
        projection: Option<OperationProjection>,
        error: Option<ErrorCode>,
    },
}

impl Evidence {
    fn finished(outcome: OperationOutcome) -> Self {
        let id = |value: Option<String>| value.and_then(|s| Uuid::parse_str(&s).ok());
        Self::Finished {
            status: outcome.status,
            run: id(outcome.run_id),
            planning: id(outcome.planning_id),
            projection: outcome.projection,
            error: outcome.error_info.map(|info| info.code),
        }
    }

    fn save(
        &self,
        root: &Path,
        token: &str,
        now: u64,
        target: Option<&str>,
    ) -> Result<bool, String> {
        let run = match self {
            Self::Admitted { run, .. } | Self::Intent { run, .. } => Some(*run),
            Self::Finished { run, .. } => *run,
        }
        .or_else(|| target.and_then(|id| Uuid::parse_str(id).ok()))
        .map(|id| id.to_string());
        let data = serde_json::to_string(self).map_err(|e| e.to_string())?;
        Store::open_writer(&root.join("events.sqlite"))?.record_receipt(
            token,
            run.as_deref(),
            &data,
            now,
            now.saturating_add(RETENTION_MS),
            MAX_RECEIPTS,
        )
    }

    fn status(self, token: &str) -> OperationStatus {
        let mut result = OperationStatus {
            operation_id: token.to_owned(),
            state: OperationState::Interrupted,
            pending_run_id: None,
            pending_planning_id: None,
            response: None,
            outcome: None,
        };
        match self {
            Self::Intent { .. } => result.state = OperationState::Unknown,
            Self::Admitted { run, planning } => {
                result.pending_run_id = Some(run.to_string());
                result.pending_planning_id = Some(planning.to_string());
            }
            Self::Finished {
                status,
                run,
                planning,
                projection,
                error,
            } => {
                result.state = OperationState::Completed;
                result.outcome = Some(OperationOutcome {
                    status,
                    projection,
                    run_id: run.map(|id| id.to_string()),
                    planning_id: planning.map(|id| id.to_string()),
                    error_info: error.map(|code| ApiErrorInfo {
                        code,
                        status: Some(status),
                        retryable: code.retryable(),
                        message:
                            "Operation failed. The original diagnostic is no longer available."
                                .into(),
                        request_id: String::new(),
                    }),
                });
            }
        }
        result
    }
}

impl ExternalEffect {
    pub(in crate::server) fn record_intent(
        self,
        root: &Path,
        token: &str,
        run: &str,
        cursor: i64,
        planning: Option<Uuid>,
    ) -> Result<(), ApiError> {
        let run = Uuid::parse_str(run).map_err(|_| ApiError::invalid("Invalid command Run"))?;
        let evidence = Evidence::Intent { run, effect: self, cursor, planning };
        if !evidence.save(root, token, now_ms(), None).map_err(ApiError::internal)? {
            return Err(ApiError::run_not_found());
        }
        Ok(())
    }
}

fn transaction_receipt(
    token: &str,
    run: Option<String>,
    evidence: Evidence,
) -> Result<crate::store::CommandReceipt, ApiError> {
    Ok(crate::store::CommandReceipt {
        token: token.to_owned(),
        run,
        payload: serde_json::to_string(&evidence).map_err(ApiError::internal)?,
        sealed: matches!(evidence, Evidence::Finished { .. }),
        committed: Default::default(),
        retention_ms: RETENTION_MS,
        capacity: MAX_RECEIPTS,
    })
}

/// The event writer inserts this provisional result in the same transaction
/// as PlanningStarted. It identifies an attempt, not a successful response.
pub(super) fn planning_receipt(
    token: &str,
    run: &str,
    planning: &str,
) -> Result<crate::store::CommandReceipt, ApiError> {
    let canonical = |id: &str| Uuid::parse_str(id).ok()
        .filter(|uuid| uuid.to_string() == id)
        .ok_or_else(|| ApiError::internal("Invalid planning admission identity"));
    let evidence = Evidence::Admitted { run: canonical(run)?, planning: canonical(planning)? };
    transaction_receipt(token, Some(run.to_owned()), evidence)
}

pub(super) fn command_receipt(
    token: &str,
    run: Option<&str>,
    projection: OperationProjection,
) -> Result<(crate::store::CommandReceipt, OperationOutcome), ApiError> {
    if let Some(run) = run {
        let id = Uuid::parse_str(run).map_err(|_| ApiError::invalid("Invalid command Run"))?;
        if id.to_string() != run {
            return Err(ApiError::invalid("Noncanonical command Run"));
        }
    } else if projection != OperationProjection::Bootstrap {
        return Err(ApiError::internal("Missing command Run"));
    }
    let outcome = OperationOutcome {
        status: 200,
        run_id: run.map(str::to_owned),
        planning_id: None,
        projection: Some(projection),
        error_info: None,
    };
    let receipt = transaction_receipt(token, outcome.run_id.clone(), Evidence::finished(outcome.clone()))?;
    Ok((receipt, outcome))
}

fn persist(root: &Path, token: &str, evidence: Evidence, target: Option<&str>) -> bool {
    match evidence.save(root, token, now_ms(), target) {
        // A Run tombstone also invalidates a response whose Run ID
        // first became known after the deletion (e.g. save_graph).
        Ok(retained) => retained,
        Err(err) => {
            // A journal failure cannot undo an already dispatched write.
            eprintln!("Could not save operation receipt: {err}");
            true
        }
    }
}

pub(super) fn admit(root: &Path, token: &str, run: &str, planning: &str) -> bool {
    let (Ok(run), Ok(planning)) = (Uuid::parse_str(run), Uuid::parse_str(planning)) else {
        return true;
    };
    persist(root, token, Evidence::Admitted { run, planning }, None)
}

pub(super) fn finish(
    root: &Path,
    token: &str,
    outcome: &OperationOutcome,
    target: Option<&str>,
) -> bool {
    persist(root, token, Evidence::finished(outcome.clone()), target)
}

fn evidence(root: &Path, token: &str, now: u64) -> Option<Evidence> {
    let reader = crate::server::history_reader(root).ok()?;
    let data = reader.read_receipt(token, now).ok()??;
    serde_json::from_str(&data).ok()
}

/// Cache pressure alone does not prove that a live attempt was interrupted.
/// Only recover a terminal result when the in-memory entry is gone.
pub(super) fn evicted_outcome(root: &Path, token: &str, now: u64) -> Option<Value> {
    let evidence @ Evidence::Finished { .. } = evidence(root, token, now)? else {
        return None;
    };
    serde_json::to_value(evidence.status(token)).ok()
}

pub(super) fn lookup(root: &Path, token: &str, now: u64) -> Option<Value> {
    serde_json::to_value(evidence(root, token, now)?.status(token)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_receipt_keeps_only_admitted_ids_then_redacted_terminal_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let other = tempfile::tempdir().unwrap();
        let store = Store::open(&root.join("events.sqlite")).unwrap();
        Store::open(&other.path().join("events.sqlite")).unwrap();
        let token = format!("{}:{}:{}", Uuid::new_v4(), now_ms(), Uuid::new_v4());
        let run = Uuid::new_v4();
        let planning = Uuid::new_v4();
        let now = now_ms();
        Evidence::Admitted { run, planning }
            .save(root, &token, now, None)
            .unwrap();
        let status = lookup(root, &token, now).unwrap();
        assert_eq!(status["state"], "interrupted");
        assert_eq!(status["pendingRunId"], run.to_string());
        assert_eq!(status["pendingPlanningId"], planning.to_string());
        assert_eq!(lookup(other.path(), &token, now), None);
        let (status, mut error) =
            error_response(ApiError::conflict("secret diagnostic"), "secret request");
        error["summary"] = json!({"runId": run, "planningId": planning, "prompt": "secret"});
        Evidence::finished(compact_outcome(None, status, &error))
            .save(root, &token, now + 10, None)
            .unwrap();
        assert!(!store
            .read_receipt(&token, now + 11)
            .unwrap()
            .unwrap()
            .contains("secret"));
        let completed = lookup(root, &token, now + RETENTION_MS).unwrap();
        assert_eq!(completed["state"], "completed");
        assert_eq!(completed["outcome"]["errorInfo"]["code"], "CONFLICT");
        assert_eq!(completed["outcome"]["planningId"], planning.to_string());
        assert_eq!(lookup(root, &token, now + RETENTION_MS + 10), None);
        assert!(matches!(
            ReceiptOwner::new(root.to_owned()).begin(
                &token,
                crate::server::commands::lookup("save_graph").unwrap(),
                &json!({}),
                1,
                "again"
            ),
            Begin::Reply(_, _)
        ));
    }
}
