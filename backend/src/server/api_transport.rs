//! Full HTTP responses live in memory. Only compact evidence survives a restart.
//! Tokens include this backend's epoch: a restart can never re-execute an old token.
mod journal;
mod owner;
mod planner;
pub(super) use planner::{plan_opening, planning_error_response};
#[cfg(all(test, feature = "fixture"))]
pub(super) use planner::planning_error;
pub(super) use journal::ExternalEffect;
pub(super) use owner::{Begin, ReceiptGuard, ReceiptOwner};
use super::commands::ReceiptPolicy;
use crate::api_contract::{
    ApiError, ApiErrorInfo, ErrorCode, OperationOutcome, OperationProjection, OperationResponse,
    OperationState, OperationStatus,
};
use serde_json::{json, Value};
use sha1_checked::{Digest, Sha1};
use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub(super) const RETENTION_MS: u64 = 15 * 60 * 1000;
pub(super) const MAX_RECEIPTS: usize = 4096;
const MAX_RESULT_BYTES: usize = 8 * 1024 * 1024;
// Ambient hook leases belong to the process. HTTP epochs belong to a Run registry.
static INSTANCE: OnceLock<String> = OnceLock::new();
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
    policy: ReceiptPolicy,
    run: Option<String>,
    created: u64,
    cached_bytes: usize,
    state: ReceiptState,
}
enum ReceiptState {
    NotDispatched,
    // A Run can have multiple Planner attempts. Bind both IDs at admission or neither.
    Pending(Option<(String, String)>),
    Interrupted((String, String)),
    // Lost SQLite acknowledgement. Never issue a second write to finish
    // an uncertain opening. A later read can only recover sealed evidence.
    Unconfirmed,
    Finished {
        completed_at: u64,
        response: Option<(u16, Value)>,
        outcome: Option<Box<OperationOutcome>>,
    },
    Unknown,
}

// Keep this fallback independent of the shared body budget and bounded by
// MAX_RECEIPTS. Never retain a prompt, graph or arbitrary response fragment.
pub(super) fn compact_outcome(
    expected: Option<OperationProjection>,
    status: u16,
    body: &Value,
) -> OperationOutcome {
    use OperationProjection::*;
    // A payload can prove the registered projection, never select a different
    // one. In particular an extension can return arbitrary snapshot-like JSON.
    let result = &body["result"];
    let state = match expected {
        Some(Snapshot) => result,
        Some(Bootstrap | Planner) => &result["snapshot"],
        None => &Value::Null,
    };
    let id = |value: &Value| value.as_str().filter(|s| !s.is_empty() && s.len() <= 128).map(str::to_owned);
    let (run_id, planning_id) = if status >= 400 {
        (id(&body["summary"]["runId"]), id(&body["planningId"]).or_else(|| id(&body["summary"]["planningId"])))
    } else {
        (id(&state["runId"]), id(&state["planningId"]).or_else(|| id(&state["planning"]["planningId"])))
    };
    let projection = expected.filter(|kind| {
        let run = run_id.is_some() && state["graph"].is_object() && state["nodes"].is_object();
        status == 200 && match kind {
            Snapshot => run && result.get("snapshot").is_none(),
            Bootstrap => (run || result.get("snapshot") == Some(&Value::Null))
                && result["config"].is_object() && result["dataPath"].is_string(),
            Planner => run && result.as_object().is_some_and(|map| map.len() == 1),
        }
    });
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
            ReceiptState::NotDispatched | ReceiptState::Interrupted(_)
                | ReceiptState::Unconfirmed | ReceiptState::Unknown => self.created,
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
    let created = parts.next()?;
    let timestamp = created.parse::<u64>().ok()?;
    let nonce = parts.next()?;
    // The exact wire spelling is the receipt key. Never allow a second
    // spelling of the same timestamp or UUID to reserve a new operation.
    if parts.next().is_some() || timestamp.to_string() != created
        || Uuid::parse_str(epoch).ok()?.to_string() != epoch
        || Uuid::parse_str(nonce).ok()?.to_string() != nonce
    {
        return None;
    }
    Some((epoch, timestamp))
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
                policy: ReceiptPolicy::Journal,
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
        self.finish_with_outcome(token, compact_outcome(None, status, body), body, bytes, now);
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
        Some(ReceiptState::Interrupted(attempt)) => {
            pending_attempt = Some(attempt.clone());
            (OperationState::Interrupted, None, None)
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

    fn command(name: &str) -> &'static crate::server::commands::Command {
        crate::server::commands::lookup(name).unwrap()
    }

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
        let (_dir, owner, id) = fixture();
        let body = json!({"revisionRunId":"run", "continuePlanningId":"previous"});
        let Begin::New(mut guard) = owner.begin(&id, command("plan_goal_stream"), &body, 1421, "first") else { panic!() };
        let reserved = owner.status(&id);
        assert!(reserved.get("pendingRunId").is_none());
        assert!(reserved.get("pendingPlanningId").is_none());

        guard.planner_started("run", "admitted");
        guard.planner_started("run", "later");
        let pending = owner.status(&id);
        assert_eq!(pending["pendingRunId"], "run");
        assert_eq!(pending["pendingPlanningId"], "admitted");

        guard.finish(200, &json!({"result":true}));
        let completed = owner.status(&id);
        assert!(completed.get("pendingRunId").is_none());
        assert!(completed.get("pendingPlanningId").is_none());
    }

    #[test]
    fn compact_receipts_keep_identity_and_status_without_permitting_replay() {
        let mut receipts = Receipts::default();
        let snapshot = json!({"graph":{}, "nodes":{}, "runId":"target", "planningId":"turn"});
        let plan = json!({"result":{"snapshot":snapshot}});
        receipts.reserve("plan", &[1], 1, 1, "first").unwrap();
        let finish = |receipts: &mut Receipts, token: &str, name: &str, body: &Value, bytes| {
            let contract = command(name).contract(&json!({})).unwrap();
            let outcome = compact_outcome(contract.compact_projection, 200, body);
            receipts.finish_with_outcome(token, outcome, body, bytes, 2);
        };
        finish(&mut receipts, "plan", "plan_goal_stream", &plan, 1024 * 1024 + 1);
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
            ("save_config", json!({"result":{"snapshot":snapshot,"dataPath":"/data","config":{}}}), json!("bootstrap")),
            ("plan_goal_stream", json!({"result":{"snapshot":snapshot,"messages":[]}}), Value::Null),
            ("reset_workspace", json!({"result":snapshot}), Value::Null),
            ("terminal_kill", plan.clone(), Value::Null),
        ] {
            receipts.reserve(name, &[1], 2, 2, name).unwrap();
            finish(&mut receipts, name, name, &body, 100);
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

    fn fixture() -> (tempfile::TempDir, std::sync::Arc<ReceiptOwner>, String) {
        let dir = tempfile::tempdir().unwrap();
        crate::store::Store::open(&dir.path().join("events.sqlite")).unwrap();
        let owner = ReceiptOwner::new(dir.path().to_owned());
        let token = format!("{}:{}:{}", owner.epoch(), now_ms(), Uuid::new_v4());
        (dir, owner, token)
    }
    #[test]
    fn identical_payloads_cannot_change_the_admitted_recovery_contract() {
        let (root, owner, _) = fixture();
        let run = Uuid::new_v4().to_string();
        let planning = Uuid::new_v4().to_string();
        let snapshot = json!({"runId":run, "planningId":planning, "graph":{}, "nodes":{}});
        let planner = json!({"snapshot":snapshot});
        let settings = json!({"snapshot":snapshot, "dataPath":"/data", "config":{}});
        for (name, request, result, expected) in [
            ("control", json!({}), &snapshot, json!("snapshot")),
            ("plan_goal_stream", json!({}), &planner, json!("planner")),
            ("save_config", json!({}), &settings, json!("bootstrap")),
            ("control", json!({}), &planner, Value::Null),
            ("save_config", json!({}), &planner, Value::Null),
            ("plan_goal_stream", json!({}), &settings, Value::Null),
            ("composer_command", json!({"operation":"send_queued"}), &planner, Value::Null),
            ("extension_command", json!({"operation":"execute"}), &snapshot, Value::Null),
        ] {
            let token = format!("{}:{}:{}", owner.epoch(), now_ms(), Uuid::new_v4());
            let Begin::New(guard) = owner.begin(&token, command(name), &request, 1421, "test") else {
                panic!("failed to admit {name}")
            };
            guard.finish_with_size(200, &json!({"result":result}), MAX_RESULT_BYTES + 1);
            let live = owner.status(&token);
            assert_eq!(live["outcome"]["projection"], expected, "{name}");
            let reopened = ReceiptOwner::new(root.path().to_owned()).status(&token);
            assert_eq!(reopened, live, "{name}");
        }
    }

    #[test]
    fn response_budgets_and_purges_are_independent_between_owners() {
        let (_first, full, _) = fixture();
        let (_second, other, _) = fixture();
        let bytes = 1024 * 1024;
        let store = |owner: &std::sync::Arc<ReceiptOwner>| {
            let token = format!("{}:{}:{}", owner.epoch(), now_ms(), Uuid::new_v4());
            let Begin::New(guard) = owner.begin(&token, command("terminal_write"), &json!({}), 1421, "store") else { panic!() };
            guard.finish_with_size(200, &json!({"result":true}), bytes);
            token
        };
        for _ in 0..MAX_RESULT_BYTES / bytes {
            assert_eq!(full.status(&store(&full))["response"]["status"], 200);
        }
        let overflow = store(&full);
        assert!(full.status(&overflow)["response"].is_null());
        let untouched = store(&other);
        full.forget_runs(None, || Ok(())).unwrap();
        assert_eq!(full.status(&overflow)["state"], "unknown");
        assert_eq!(other.status(&untouched)["response"]["status"], 200);
        assert_eq!(full.status(&store(&full))["response"]["status"], 200);
    }

    #[test]
    fn receipts_deduplicate_pending_and_completed_writes_and_reject_changed_payloads() {
        let (_dir, owner, token) = fixture();
        let body = json!({"action":"approve"});
        let Begin::New(guard) = owner.begin(&token, command("control"), &body, 1421, "first") else {
            panic!()
        };
        assert_eq!(owner.status(&token)["state"], "pending");
        assert!(matches!(
            owner.begin(&token, command("control"), &body, 1421, "second"),
            Begin::Reply(409, _)
        ));
        guard.finish(200, &json!({"result":{"runId":"run"}}));
        assert!(matches!(
            owner.begin(&token, command("control"), &body, 1421, "third"),
            Begin::Reply(200, _)
        ));
        assert!(matches!(
            owner.begin(&token, command("control"), &json!({"action":"stop"}), 1421, "fourth"),
            Begin::Reply(409, _)
        ));
        assert_eq!(owner.status(&token)["state"], "completed");
    }
    #[test]
    fn run_lookup_retry_can_be_claimed_once_and_never_reopens_a_dispatched_write() {
        let (_dir, owner, token) = fixture();
        let body = json!({"action":"pause"});
        let attempt = || owner.begin(&token, command("control"), &body, 1421, "request");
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
        assert_eq!(owner.status(&token)["state"], "completed");
    }
    #[test]
    fn receipts_never_repeat_unknown_expired_or_restarted_operations() {
        let (_dir, owner, token) = fixture();
        let Begin::New(guard) = owner.begin(&token, command("save_graph"), &json!({}), 1421, "first") else {
            panic!()
        };
        drop(guard);
        assert_eq!(owner.status(&token)["state"], "unknown");
        assert!(matches!(
            owner.begin(&token, command("save_graph"), &json!({}), 1421, "again"),
            Begin::Reply(409, _)
        ));
        for stale in [
            format!("{}:0:{}", owner.epoch(), Uuid::new_v4()),
            format!("{}:{}:{}", Uuid::new_v4(), now_ms(), Uuid::new_v4()),
        ] {
            assert!(matches!(
                owner.begin(&stale, command("save_graph"), &json!({}), 1421, "stale"),
                Begin::Reply(409, _)
            ));
        }
    }
}
