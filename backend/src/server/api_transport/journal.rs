//! Read-only recovery across backend epochs. An old token is never admitted
//! for execution, even when its terminal result is still recoverable.
use super::*;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::path::Path;

// Explicit allowlist: no fingerprint, request body, raw response, client
// request ID, or diagnostic text (which can contain prompts and secrets).
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
enum Evidence {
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

    fn save(&self, root: &Path, token: &str, now: u64) -> Result<bool, String> {
        let run = match self {
            Self::Admitted { run, .. } => Some(*run),
            Self::Finished { run, .. } => *run,
        }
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
                        message: "Operation failed before the backend restarted".into(),
                        request_id: String::new(),
                    }),
                });
            }
        }
        result
    }
}

impl ReceiptGuard {
    pub(in crate::server) fn for_service(
        mut self,
        service: &std::sync::Arc<crate::server::Service>,
        command: &str,
    ) -> Self {
        let root = crate::server::known_service_root(service)
            .or_else(|| service.runtime.try_lock().ok().map(|rt| rt.root.clone()));
        // The cleanup operation's own acknowledgement must survive its purge.
        if !matches!(command, "delete_run" | "delete_workspace" | "clear_history") {
            if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
                if let Some(receipt) = receipts.entries.get_mut(&self.token) {
                    receipt.root = root.clone();
                }
            }
        }
        // Keystrokes and terminal dimensions have no surviving consumer.
        if !matches!(command, "terminal_write" | "terminal_resize") {
            self.root = root;
        }
        self
    }

    fn persist(&self, evidence: Evidence) -> bool {
        let Some(root) = &self.root else { return true };
        match evidence.save(root, &self.token, now_ms()) {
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

    pub(super) fn persist_admission(&self, run: &str, planning: &str) {
        if let (Ok(run), Ok(planning)) = (Uuid::parse_str(run), Uuid::parse_str(planning)) {
            self.persist(Evidence::Admitted { run, planning });
        }
    }

    pub(super) fn persist_result(&self, outcome: &OperationOutcome) -> bool {
        self.root.is_none() || self.persist(Evidence::finished(outcome.clone()))
    }
}

pub(super) fn lookup(root: &Path, token: &str, now: u64) -> Option<Value> {
    let reader = crate::server::history_reader(root).ok()?;
    let data = reader.read_receipt(token, now).ok()??;
    let evidence = serde_json::from_str::<Evidence>(&data).ok()?;
    serde_json::to_value(evidence.status(token)).ok()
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
            .save(root, &token, now)
            .unwrap();
        let status = lookup(root, &token, now).unwrap();
        assert_eq!(status["state"], "interrupted");
        assert_eq!(status["pendingRunId"], run.to_string());
        assert_eq!(status["pendingPlanningId"], planning.to_string());
        assert_eq!(lookup(other.path(), &token, now), None);
        let (status, mut error) =
            error_response(ApiError::conflict("secret diagnostic"), "secret request");
        error["summary"] = json!({"runId": run, "planningId": planning, "prompt": "secret"});
        Evidence::finished(compact_outcome(status, &error))
            .save(root, &token, now + 10)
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
            begin(&token, "save_graph", &json!({}), 1, "again"),
            Begin::Reply(_, _)
        ));
    }
}
