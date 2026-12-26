//! Full HTTP responses live in memory. Only compact evidence survives a restart.
//! Tokens include this backend's epoch: a restart can never re-execute an old token.
mod journal;
use crate::api_contract::{
    ApiError, ApiErrorInfo, ErrorCode, OperationOutcome, OperationProjection, OperationResponse,
    OperationState, OperationStatus,
};
use serde_json::{json, Value};
use sha1_checked::{Digest, Sha1};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const RETENTION_MS: u64 = 15 * 60 * 1000;
const MAX_RECEIPTS: usize = 4096;
const MAX_RESULT_BYTES: usize = 8 * 1024 * 1024;
static INSTANCE: OnceLock<String> = OnceLock::new();
static RECEIPTS: OnceLock<Mutex<Receipts>> = OnceLock::new();
pub(super) fn instance() -> &'static str {
    INSTANCE.get_or_init(|| Uuid::new_v4().to_string())
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn error_response(error: ApiError, request_id: &str) -> (u16, Value) {
    let info = ApiErrorInfo {
        code: error.code,
        status: Some(error.code.status()),
        message: error.message,
        retryable: error.code.retryable(),
        request_id: request_id.into(),
    };
    (
        info.code.status(),
        json!({"error":info.message,"errorInfo":info}),
    )
}

fn error(code: ErrorCode, message: &str, request_id: &str) -> (u16, Value) {
    error_response(ApiError::new(code, message), request_id)
}

struct Receipt {
    fingerprint: Vec<u8>,
    root: Option<std::path::PathBuf>,
    run: Option<String>,
    created: u64,
    cached_bytes: usize,
    state: ReceiptState,
}
enum ReceiptState {
    NotDispatched,
    // A Run can have multiple Planner attempts. Bind both IDs at admission or neither.
    Pending(Option<(String, String)>),
    Finished {
        completed_at: u64,
        response: Option<(u16, Value)>,
        outcome: Option<Box<OperationOutcome>>,
    },
    Unknown,
}

// Keep this fallback independent of the shared body budget and bounded by
// MAX_RECEIPTS. Never retain a prompt, graph or arbitrary response fragment.
fn compact_outcome(status: u16, body: &Value) -> OperationOutcome {
    let result = &body["result"];
    let wrapped = result["snapshot"].is_object();
    let state = if wrapped { &result["snapshot"] } else { result };
    let id = |value: &Value| value.as_str().filter(|s| !s.is_empty() && s.len() <= 128).map(str::to_owned);
    let run_id = id(&state["runId"]).or_else(|| id(&body["summary"]["runId"]));
    let planning_id = id(&state["planningId"]).or_else(|| id(&state["planning"]["planningId"]))
        .or_else(|| id(&body["planningId"]))
        .or_else(|| id(&body["summary"]["planningId"]));
    let projection = if status != 200 || !state["graph"].is_object() || !state["nodes"].is_object() {
        None
    } else if !wrapped && run_id.is_some() {
        Some(OperationProjection::Snapshot)
    } else if wrapped && result["config"].is_object() && result["dataPath"].is_string() {
        // save_config intentionally omits the conversations catalog.
        Some(OperationProjection::Bootstrap)
    } else if wrapped && run_id.is_some() && result.as_object().is_some_and(|map| map.len() == 1) {
        Some(OperationProjection::Planner)
    } else {
        None
    };
    let error_info = (status >= 400).then(|| ApiErrorInfo {
        code: serde_json::from_value(body["errorInfo"]["code"].clone()).unwrap_or(ErrorCode::InternalError),
        status: Some(status),
        message: body["error"].as_str().unwrap_or("Operation failed").chars().take(256).collect(),
        retryable: body["errorInfo"]["retryable"] == true,
        request_id: id(&body["errorInfo"]["requestId"]).unwrap_or_default(),
    });
    OperationOutcome { status, run_id, planning_id, projection, error_info }
}

impl Receipt {
    fn expires_at(&self) -> Option<u64> {
        // A long-running operation gets its lookup window after completion.
        let since = match self.state {
            ReceiptState::Pending(_) => return None,
            ReceiptState::Finished { completed_at, .. } => completed_at,
            ReceiptState::NotDispatched | ReceiptState::Unknown => self.created,
        };
        Some(since.saturating_add(RETENTION_MS))
    }

    fn is_live_at(&self, now: u64) -> bool {
        self.expires_at().is_none_or(|at| at > now)
    }
}

#[derive(Default)]
struct Receipts {
    entries: HashMap<String, Receipt>,
    result_bytes: usize,
    retired_through: Option<u64>,
    last_sweep_ms: u64,
}

fn parse_token(token: &str) -> Option<(&str, u64)> {
    if token.len() > 96 { return None; }
    let mut parts = token.split(':');
    let epoch = parts.next()?;
    Uuid::parse_str(epoch).ok()?;
    let timestamp = parts.next()?.parse::<u64>().ok()?;
    Uuid::parse_str(parts.next()?).ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((epoch, timestamp))
}

fn token_time(token: &str) -> Option<u64> {
    let (epoch, time) = parse_token(token)?;
    (epoch == instance()).then_some(time)
}

pub(super) enum Begin {
    New(ReceiptGuard),
    Reply(u16, Value),
}
pub(super) struct ReceiptGuard {
    token: String,
    finished: bool,
    root: Option<std::path::PathBuf>,
}
impl ReceiptGuard {
    // Publish only an admitted identity (never a provisional request field).
    // A connection lost before run_started can then follow the same live log.
    pub(super) fn planner_started(&self, run_id: &str, planning_id: &str) {
        if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
            if let Some(Receipt {
                state: ReceiptState::Pending(attempt),
                run, ..
            }) = receipts.entries.get_mut(&self.token)
            {
                if attempt.is_some() { return; }
                *run = Some(run_id.to_owned());
                *attempt = Some((run_id.to_owned(), planning_id.to_owned()));
                drop(receipts);
                self.persist_admission(run_id, planning_id);
            }
        }
    }

    /// Routing failed before dispatch. Keep the fingerprint, but allow one
    /// later, identical request to claim this token again.
    pub(super) fn not_dispatched(mut self) {
        if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
            if let Some(receipt) = receipts.entries.get_mut(&self.token) {
                if matches!(receipt.state, ReceiptState::Pending(_)) {
                    receipt.state = ReceiptState::NotDispatched;
                }
            }
        }
        self.finished = true;
    }

    pub(super) fn finish(self, status: u16, body: &Value) {
        let bytes = body.to_string().len();
        self.finish_with_size(status, body, bytes);
    }

    pub(super) fn finish_with_size(mut self, status: u16, body: &Value, bytes: usize) {
        // Bind the result before releasing the mutex for I/O. A deletion
        // during that write retires this token and wins over a late finish.
        let mut outcome = compact_outcome(status, body);
        let mut bound_error = None;
        if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
            let Some(receipt) = receipts.entries.get_mut(&self.token) else { return };
            let ReceiptState::Pending(attempt) = &receipt.state else { return };
            if let Some((run, planning)) = attempt {
                // A failed response projection may have lost both IDs.
                outcome.run_id = Some(run.clone());
                outcome.planning_id = Some(planning.clone());
                if status >= 400 && body["summary"].is_null() {
                    let mut error = body.clone();
                    error["runId"] = json!(run);
                    error["planningId"] = json!(planning);
                    bound_error = Some(error);
                }
            }
            if let Some(id) = &outcome.run_id {
                receipt.run = Some(id.clone());
            }
        }
        if self.persist_result(&outcome) {
            if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
                let (body, bytes) = bound_error.as_ref().map_or((body, bytes), |v| (v, v.to_string().len()));
                receipts.finish_with_outcome(&self.token, outcome, body, bytes, now_ms());
            }
            self.finished = true;
        }
    }
}
impl Drop for ReceiptGuard {
    fn drop(&mut self) {
        if !self.finished {
            if let Ok(mut receipts) = RECEIPTS.get_or_init(Default::default).lock() {
                if let Some(receipt) = receipts.entries.get_mut(&self.token) {
                    receipt.state = ReceiptState::Unknown;
                }
            }
        }
    }
}

pub(super) fn begin(
    token: &str,
    command: &str,
    body: &Value,
    port: u16,
    request_id: &str,
) -> Begin {
    let now = now_ms();
    let Some(created) = token_time(token).filter(|time| {
        *time <= now.saturating_add(60_000) && now.saturating_sub(*time) < RETENTION_MS
    }) else {
        let (status, body) = error(ErrorCode::OperationOutcomeUnknown, "Operation belongs to a restarted backend or has expired; inspect current state before retrying", request_id);
        return Begin::Reply(status, body);
    };
    let mut hash = Sha1::new();
    hash.update(port.to_be_bytes());
    hash.update(command.as_bytes());
    hash.update([0]);
    hash.update(serde_json::to_vec(body).unwrap_or_default());
    let fingerprint = hash.try_finalize();
    if fingerprint.has_collision() {
        let (status, body) = error(
            ErrorCode::InvalidRequest,
            "Invalid operation fingerprint",
            request_id,
        );
        return Begin::Reply(status, body);
    }
    let fingerprint = fingerprint.hash();
    let mut receipts = RECEIPTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match receipts.reserve(token, &fingerprint, created, now, request_id) {
        Ok(()) => {
            if let Some(receipt) = receipts.entries.get_mut(token) {
                receipt.run = body["runId"].as_str().or_else(|| body["revisionRunId"].as_str())
                    .filter(|id| !id.is_empty() && id.len() <= 128).map(str::to_owned);
            }
            Begin::New(ReceiptGuard { token: token.into(), finished: false, root: None })
        }
        Err((status, body)) => Begin::Reply(status, body),
    }
}

impl Receipts {
    fn reserve(
        &mut self,
        token: &str,
        fingerprint: &[u8],
        created: u64,
        now: u64,
        request_id: &str,
    ) -> Result<(), (u16, Value)> {
        // Sweep expired receipts periodically or under capacity pressure rather
        // than scanning all entries (up to 4096) on every mutating request.
        if self.entries.len() >= MAX_RECEIPTS || now.saturating_sub(self.last_sweep_ms) >= 60_000 {
            self.retire_expiring_by(now, now);
            self.last_sweep_ms = now;
        }
        let retired = || {
            error(
                ErrorCode::OperationOutcomeUnknown,
                "Operation receipt was retired; inspect current state before retrying",
                request_id,
            )
        };
        if let Some(receipt) = self.entries.get_mut(token) {
            // A fast client clock can keep the token valid past completion
            // expiry. Fence it even if the next periodic sweep isn't due.
            if !receipt.is_live_at(now) {
                self.retire_expiring_by(now, now);
                return Err(retired());
            }
            let (status, body) = if receipt.fingerprint != &fingerprint[..] {
                error(
                    ErrorCode::IdempotencyConflict,
                    "Operation ID was already used for a different request",
                    request_id,
                )
            } else {
                match &receipt.state {
                    ReceiptState::NotDispatched => {
                        receipt.state = ReceiptState::Pending(None);
                        return Ok(());
                    }
                    ReceiptState::Finished {
                        response: Some((status, body)),
                        ..
                    } => (*status, body.clone()),
                    ReceiptState::Pending(_) => error(
                        ErrorCode::OperationInProgress,
                        "Operation is still running; query operation_status",
                        request_id,
                    ),
                    _ => error(
                        ErrorCode::OperationOutcomeUnknown,
                        "Operation result is unavailable; inspect current state before retrying",
                        request_id,
                    ),
                }
            };
            return Err((status, body));
        }
        if self.retired_through.is_some_and(|cutoff| created <= cutoff) {
            return Err(retired());
        }
        if self.entries.len() >= MAX_RECEIPTS {
            self.retire_completed(now);
            if self.retired_through.is_some_and(|cutoff| created <= cutoff) {
                return Err(retired());
            }
        }
        if self.entries.len() >= MAX_RECEIPTS {
            let (status, body) = error(
                ErrorCode::CapacityExceeded,
                "Too many operations; retry later",
                request_id,
            );
            return Err((status, body));
        }
        self.entries.insert(
            token.into(),
            Receipt {
                fingerprint: fingerprint.to_vec(),
                root: None,
                run: None,
                created,
                cached_bytes: 0,
                state: ReceiptState::Pending(None),
            },
        );
        Ok(())
    }

    fn retire_completed(&mut self, now: u64) {
        let mut expirations: Vec<_> = self
            .entries
            .values()
            .filter(|receipt| receipt.created <= now)
            .filter_map(Receipt::expires_at)
            .collect();
        if expirations.is_empty() {
            return;
        }
        expirations.sort_unstable();
        let cutoff = expirations[(MAX_RECEIPTS / 4).min(expirations.len()) - 1];
        self.retire_expiring_by(cutoff, now);
    }

    fn retire_expiring_by(&mut self, cutoff: u64, now: u64) {
        // Rank results by expiration, but fence forgotten tokens by issuance.
        // Future tokens must wait for the clock to catch up before retirement.
        self.entries.retain(|_, receipt| {
            if receipt.created > now || receipt.is_live_at(cutoff) {
                return true;
            }
            self.retired_through = Some(self.retired_through.unwrap_or(0).max(receipt.created));
            self.result_bytes -= receipt.cached_bytes;
            false
        });
    }

    #[cfg(test)]
    fn finish(&mut self, token: &str, status: u16, body: &Value, bytes: usize, now: u64) {
        self.finish_with_outcome(token, compact_outcome(status, body), body, bytes, now);
    }

    fn finish_with_outcome(&mut self, token: &str, outcome: OperationOutcome, body: &Value, bytes: usize, now: u64) {
        let Some(receipt) = self.entries.get_mut(token) else {
            return;
        };
        if !matches!(receipt.state, ReceiptState::Pending(_)) { return; }
        let status = outcome.status;
        self.result_bytes = self.result_bytes.saturating_sub(receipt.cached_bytes);
        let cached = if bytes <= 1024 * 1024 && self.result_bytes + bytes <= MAX_RESULT_BYTES {
            self.result_bytes += bytes;
            Some((status, body.clone()))
        } else {
            None
        };
        receipt.cached_bytes = if cached.is_some() { bytes } else { 0 };
        receipt.state = ReceiptState::Finished {
            completed_at: now,
            outcome: cached.is_none().then(|| Box::new(outcome)),
            response: cached,
        };
    }
}

/// Drop response data without making any forgotten write dispatchable.
pub(super) fn forget_runs(root: &std::path::Path, runs: Option<&[String]>) {
    let Some(cache) = RECEIPTS.get() else { return };
    let mut receipts = cache.lock().unwrap_or_else(|e| e.into_inner());
    let runs = runs.map(|ids| ids.iter().collect::<std::collections::HashSet<_>>());
    let mut released = 0;
    for receipt in receipts.entries.values_mut() {
        if receipt.root.as_deref() != Some(root) { continue; }
        if let Some(ids) = &runs {
            if !receipt.run.as_ref().is_some_and(|id| ids.contains(id)) { continue; }
        }
        released += std::mem::take(&mut receipt.cached_bytes);
        receipt.state = ReceiptState::Unknown;
    }
    receipts.result_bytes -= released;
}

pub(super) fn status_for_service(service: &std::sync::Arc<super::Service>, token: &str) -> Value {
    if parse_token(token).is_some_and(|(epoch, _)| epoch != instance()) {
        if let Some(status) = super::service_data_root(service).ok()
            .and_then(|root| journal::lookup(&root, token, now_ms()))
        {
            return status;
        }
    }
    operation_status(token)
}

pub(super) fn operation_status(token: &str) -> Value {
    let receipts = RECEIPTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    operation_status_at(&receipts, token, now_ms())
}

fn operation_status_at(receipts: &Receipts, token: &str, now: u64) -> Value {
    let mut pending_attempt = None;
    let (state, response, outcome) = match receipts
        .entries
        .get(token)
        .filter(|receipt| receipt.is_live_at(now))
        .map(|receipt| &receipt.state)
    {
        Some(ReceiptState::NotDispatched) => (OperationState::NotDispatched, None, None),
        Some(ReceiptState::Pending(attempt)) => {
            pending_attempt = attempt.clone();
            (OperationState::Pending, None, None)
        }
        Some(ReceiptState::Finished { response, outcome, .. }) => (
            OperationState::Completed,
            response.as_ref().map(|(status, body)| OperationResponse {
                status: *status,
                body: body.clone(),
            }),
            outcome.as_deref().cloned(),
        ),
        _ => (OperationState::Unknown, None, None),
    };
    let (pending_run_id, pending_planning_id) = pending_attempt.unzip();
    serde_json::to_value(OperationStatus {
        operation_id: token.into(),
        pending_run_id,
        pending_planning_id,
        state,
        response,
        outcome,
    })
    .expect("JSON-only operation receipt")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn api_contract_error_codes_are_independent_of_display_text() {
        use crate::model::{ExecutionFailure, FailureKind};
        let diagnostic = "already stale: Wait for database is poisoned, not found";
        for (failure, status, code, retryable) in [
            (ApiError::invalid(diagnostic), 400, "INVALID_REQUEST", false),
            (
                ApiError::invalid(ApiError::lookup_busy().message),
                400,
                "INVALID_REQUEST",
                false,
            ),
            (
                ApiError::invalid("Run not found"),
                400,
                "INVALID_REQUEST",
                false,
            ),
            (ApiError::missing("记录不存在"), 404, "NOT_FOUND", false),
            (
                ApiError::new(ErrorCode::RunLookupBusy, "正在加载"),
                503,
                "RUN_LOOKUP_BUSY",
                true,
            ),
            (
                ExecutionFailure::new(FailureKind::WorkspaceConflict, "版本已变化").into(),
                409,
                "CONFLICT",
                false,
            ),
            (
                ExecutionFailure::new(FailureKind::Persistence, "无法保存").into(),
                500,
                "INTERNAL_ERROR",
                false,
            ),
        ] {
            let message = failure.message.clone();
            let (http, body) = error_response(failure, "correlation");
            assert_eq!(http, status);
            assert_eq!(body["error"], message);
            assert_eq!(
                body["errorInfo"],
                json!({"code":code,"status":status,"message":message,
                "retryable":retryable,"requestId":"correlation"})
            );
        }
    }

    #[test]
    fn expired_completion_cannot_replay_between_sweeps_with_a_fast_client_clock() {
        let mut receipts = Receipts::default();
        let created = 30_000; // Client clock is 30 seconds ahead of the server.
        let body = json!({"result": "ok"});
        receipts.reserve("id", &[1], created, 0, "first").unwrap();
        receipts.finish("id", 200, &body, body.to_string().len(), 0);

        let before = RETENTION_MS - 1;
        // This replay also triggers a sweep just before expiration.
        assert_eq!(
            receipts.reserve("id", &[1], created, before, "replay"),
            Err((200, body))
        );
        assert_eq!(
            operation_status_at(&receipts, "id", RETENTION_MS)["state"],
            "unknown"
        );
        // The first retry sees an expired receipt, the second a retired token.
        for now in [RETENTION_MS, RETENTION_MS + 1] {
            let (_, error) = receipts
                .reserve("id", &[1], created, now, "retry")
                .unwrap_err();
            assert_eq!(error["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
        }
        assert_eq!(receipts.result_bytes, 0);
    }

    #[test]
    fn receipt_capacity_reclaims_completed_operations_without_replaying_retired_tokens() {
        let mut receipts = Receipts::default();
        let body = json!({"result": "completed"});
        let bytes = body.to_string().len();
        receipts.reserve("long", &[1], 0, 0, "long").unwrap();
        receipts.reserve("pending", &[1], 1, 1, "pending").unwrap();
        for i in 0..MAX_RECEIPTS + 16 {
            let token = format!("finished-{i}");
            let time = 2 + i as u64;
            if i == MAX_RECEIPTS - 2 {
                // The oldest token finishes just before capacity eviction.
                receipts.finish("long", 200, &body, bytes, time);
            }
            receipts.reserve(&token, &[2], time, time, "new").unwrap();
            receipts.finish(&token, 200, &body, bytes, time);
        }
        let now = MAX_RECEIPTS as u64 + 100;
        assert_eq!(
            operation_status_at(&receipts, "long", now)["state"],
            "completed"
        );
        let rejected = receipts
            .reserve("finished-0", &[2], 2, now, "retired")
            .unwrap_err();
        assert_eq!(rejected.1["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
        assert_eq!(
            receipts
                .reserve("delayed-old-id", &[3], 2, now, "delayed")
                .unwrap_err()
                .1["errorInfo"]["code"],
            "OPERATION_OUTCOME_UNKNOWN"
        );
        let pending = receipts
            .reserve("pending", &[1], 1, now, "pending-again")
            .unwrap_err();
        assert_eq!(pending.1["errorInfo"]["code"], "OPERATION_IN_PROGRESS");
        receipts.finish("pending", 200, &body, bytes, now);
        assert_eq!(
            receipts
                .reserve("pending", &[1], 1, now, "late-completion")
                .unwrap_err()
                .0,
            200
        );
        let last = format!("finished-{}", MAX_RECEIPTS + 15);
        assert_eq!(
            receipts
                .reserve(&last, &[2], now - 83, now, "replay")
                .unwrap_err()
                .0,
            200
        );
        assert!(receipts.entries.len() <= MAX_RECEIPTS);
        assert_eq!(
            receipts.result_bytes,
            receipts
                .entries
                .values()
                .map(|entry| entry.cached_bytes)
                .sum::<usize>()
        );
    }

    #[test]
    fn planner_receipt_advertises_only_the_admitted_pending_run_and_attempt() {
        let id = token();
        let body = json!({"revisionRunId":"run", "continuePlanningId":"previous"});
        let Begin::New(guard) = begin(&id, "plan_goal_stream", &body, 1421, "first") else { panic!() };
        let reserved = operation_status(&id);
        assert!(reserved.get("pendingRunId").is_none());
        assert!(reserved.get("pendingPlanningId").is_none());

        guard.planner_started("run", "admitted");
        guard.planner_started("run", "later");
        let pending = operation_status(&id);
        assert_eq!(pending["pendingRunId"], "run");
        assert_eq!(pending["pendingPlanningId"], "admitted");

        guard.finish(200, &json!({"result":true}));
        let completed = operation_status(&id);
        assert!(completed.get("pendingRunId").is_none());
        assert!(completed.get("pendingPlanningId").is_none());
    }

    #[test]
    fn compact_receipts_keep_identity_and_status_without_permitting_replay() {
        let mut receipts = Receipts::default();
        let snapshot = json!({"graph":{}, "nodes":{}, "runId":"target", "planningId":"turn"});
        let plan = json!({"result":{"snapshot":snapshot}});
        receipts.reserve("plan", &[1], 1, 1, "first").unwrap();
        receipts.finish("plan", 200, &plan, 1024 * 1024 + 1, 2);
        let result = operation_status_at(&receipts, "plan", 3);
        assert_eq!(result["state"], "completed");
        assert!(result["response"].is_null());
        assert_eq!(result["outcome"], json!({"runId":"target", "planningId":"turn", "status":200,
            "projection":"planner", "errorInfo":null}));
        assert_eq!(receipts.result_bytes, 0);
        assert_eq!(receipts.reserve("plan", &[1], 1, 3, "again").unwrap_err().1["errorInfo"]["code"],
            "OPERATION_OUTCOME_UNKNOWN");
        receipts.result_bytes = MAX_RESULT_BYTES;
        for (name, body, projection) in [
            ("control", json!({"result":snapshot}), json!("snapshot")),
            ("settings", json!({"result":{"snapshot":snapshot,"dataPath":"/data","config":{}}}), json!("bootstrap")),
            ("other", json!({"result":{"snapshot":snapshot,"messages":[]}}), Value::Null),
        ] {
            receipts.reserve(name, &[1], 2, 2, name).unwrap();
            receipts.finish(name, 200, &body, 100, 2);
            assert_eq!(operation_status_at(&receipts, name, 3)["outcome"]["projection"], projection);
        }
        receipts.reserve("fail", &[2], 3, 3, "error").unwrap();
        let (_, body) = error_response(ApiError::conflict("错".repeat(5000)), "err");
        receipts.finish("fail", 409, &body, 15000, 4);
        let error = operation_status_at(&receipts, "fail", 5);
        assert_eq!(error["outcome"]["status"], 409);
        assert_eq!(error["outcome"]["errorInfo"]["code"], "CONFLICT");
        assert!(error.to_string().len() < 1500);
    }

    #[test]
    fn receipt_lookup_retains_a_long_running_plan_from_completion() {
        let mut receipts = Receipts::default();
        let created = 100_000;
        let completed = created + RETENTION_MS + 1;
        let expires = completed + RETENTION_MS;
        let body = json!({"result":{"snapshot":{"runId":"run"}}});
        receipts
            .reserve("plan", &[1], created, created, "start")
            .unwrap();
        assert_eq!(
            operation_status_at(&receipts, "plan", completed)["state"],
            "pending"
        );
        receipts.finish("plan", 200, &body, body.to_string().len(), completed);

        // Another write sweeps expired receipts while the client reconnects.
        receipts
            .reserve("other", &[2], completed, completed, "sweep")
            .unwrap();
        let status = operation_status_at(&receipts, "plan", expires - 1);
        assert_eq!(status["state"], "completed");
        assert_eq!(status["response"], json!({"status":200, "body":body}));
        assert_eq!(
            operation_status_at(&receipts, "plan", expires)["state"],
            "unknown"
        );
        receipts
            .reserve("new", &[3], expires, expires, "expire")
            .unwrap();
        assert_eq!(receipts.result_bytes, 0);
        assert_eq!(receipts.retired_through, Some(created));
    }

    #[test]
    fn receipt_expiry_cannot_reopen_an_operation_after_clock_rollback() {
        let mut receipts = Receipts::default();
        let created = 100_000;
        receipts.reserve("old", &[1], created, created, "first").unwrap();
        receipts.finish("old", 200, &json!(true), 4, created);
        let later = created + RETENTION_MS;
        receipts.reserve("sweep", &[2], later, later, "sweep").unwrap();
        assert_eq!(receipts.result_bytes, 0);
        assert!(!receipts.entries.contains_key("old"));
        let retry = receipts.reserve("old", &[1], created, later - 1, "retry").unwrap_err();
        assert_eq!(retry.1["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
        receipts.reserve("fresh", &[3], later - 1, later - 1, "fresh").unwrap();
    }

    #[test]
    fn receipt_capacity_protects_future_tokens_until_the_clock_catches_up() {
        let mut receipts = Receipts::default();
        let now = 100_000;
        let created = now + 30_000;
        let body = json!({"result": true});
        let bytes = body.to_string().len();
        for i in 0..MAX_RECEIPTS {
            let token = i.to_string();
            receipts.reserve(&token, &[1], created, now, "new").unwrap();
            receipts.finish(&token, 200, &body, bytes, now);
        }
        let overflow = receipts.reserve("later", &[2], created + 1, now, "new").unwrap_err();
        assert_eq!(overflow.0, 429);
        assert_eq!(receipts.retired_through, None);
        assert_eq!(receipts.reserve("0", &[1], created, now, "retry"), Err((200, body)));
        assert_eq!(receipts.result_bytes, MAX_RECEIPTS * bytes);

        receipts.reserve("later", &[2], created + 1, created + 1, "new").unwrap();
        assert_eq!(receipts.result_bytes, 0);
        let retired = receipts.reserve("0", &[1], created, created + 1, "retry").unwrap_err();
        assert_eq!(retired.1["errorInfo"]["code"], "OPERATION_OUTCOME_UNKNOWN");
    }

    #[test]
    fn receipt_capacity_never_evicts_running_operations() {
        let mut receipts = Receipts::default();
        for i in 0..MAX_RECEIPTS {
            receipts
                .reserve(&i.to_string(), &[1], i as u64, i as u64, "pending")
                .unwrap();
        }
        let reply = receipts
            .reserve("overflow", &[1], 10000, 10000, "overflow")
            .unwrap_err();
        assert_eq!(reply.0, 429);
        assert_eq!(
            receipts
                .reserve("0", &[1], 0, 10000, "retry")
                .unwrap_err()
                .1["errorInfo"]["code"],
            "OPERATION_IN_PROGRESS"
        );
        assert_eq!(receipts.entries.len(), MAX_RECEIPTS);
    }

    fn token() -> String {
        format!("{}:{}:{}", instance(), now_ms(), Uuid::new_v4())
    }
    #[test]
    fn receipts_deduplicate_pending_and_completed_writes_and_reject_changed_payloads() {
        let token = token();
        let body = json!({"action":"approve"});
        let Begin::New(guard) = begin(&token, "control", &body, 1421, "first") else {
            panic!()
        };
        assert_eq!(operation_status(&token)["state"], "pending");
        assert!(matches!(
            begin(&token, "control", &body, 1421, "second"),
            Begin::Reply(409, _)
        ));
        guard.finish(200, &json!({"result":{"runId":"run"}}));
        assert!(matches!(
            begin(&token, "control", &body, 1421, "third"),
            Begin::Reply(200, _)
        ));
        assert!(matches!(
            begin(&token, "control", &json!({"action":"stop"}), 1421, "fourth"),
            Begin::Reply(409, _)
        ));
        assert_eq!(operation_status(&token)["state"], "completed");
    }
    #[test]
    fn run_lookup_retry_can_be_claimed_once_and_never_reopens_a_dispatched_write() {
        let token = token();
        let body = json!({"action":"pause"});
        let attempt = || begin(&token, "control", &body, 1421, "request");
        let Begin::New(first) = attempt() else {
            panic!()
        };
        first.not_dispatched();
        let Begin::New(retry) = attempt() else {
            panic!()
        };
        assert!(
            matches!(attempt(), Begin::Reply(409, ref info) if info["errorInfo"]["code"] == "OPERATION_IN_PROGRESS")
        );
        // The same error *from dispatch* has a final receipt. A status or
        // error-code match alone must never authorize replay of a mutation.
        let (status, busy) = error_response(ApiError::lookup_busy(), "request");
        retry.finish(status, &busy);
        assert!(matches!(attempt(), Begin::Reply(503, info) if info == busy));
        assert_eq!(operation_status(&token)["state"], "completed");
    }
    #[test]
    fn receipts_never_repeat_unknown_expired_or_restarted_operations() {
        let token = token();
        let Begin::New(guard) = begin(&token, "save_graph", &json!({}), 1421, "first") else {
            panic!()
        };
        drop(guard);
        assert_eq!(operation_status(&token)["state"], "unknown");
        assert!(matches!(
            begin(&token, "save_graph", &json!({}), 1421, "again"),
            Begin::Reply(409, _)
        ));
        for stale in [
            format!("{}:0:{}", instance(), Uuid::new_v4()),
            format!("{}:{}:{}", Uuid::new_v4(), now_ms(), Uuid::new_v4()),
        ] {
            assert!(matches!(
                begin(&stale, "save_graph", &json!({}), 1421, "stale"),
                Begin::Reply(409, _)
            ));
        }
    }
}
