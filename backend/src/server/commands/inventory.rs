//! Offline inventory of /api POST commands, including non-callable policy defaults.
use super::*;
use crate::server::protocol;
use serde_json::json;

impl Registration<'_> {
    fn describe(&self, name: &str, operation: &str) -> Value {
        let command = self.command;
        let contract = self.contract();
        let identity = contract.policy.identity;
        // HTTP streams do not go through the normal JSON service lookup.
        let target = match command.handler {
            Handler::PlanStream => json!("PlannerTurn"),
            Handler::TerminalStream => json!("TerminalSessions"),
            Handler::TuiStream => json!("SessionSurfaces"),
            _ => json!(command.route),
        };
        let mut row = json!({
            "command": name,
            "operation": operation,
            "callable": self.callable,
            "policySource": if operation.is_empty() { "default" }
                else if self.policy.is_some() { "override" } else { "inherited" },
            "route": command.route,
            "target": target,
            "httpIdentity": identity,
            "httpRetention": (identity == RequestIdentity::ConnectionToken).then_some(command.receipt),
            "businessReceipt": (identity == RequestIdentity::BusinessRequestId).then_some("QueueWithdrawalRecorded"),
        });
        if let Value::Object(fields) = json!(contract) {
            row.as_object_mut().unwrap().extend(fields);
        }
        row
    }
}

/// Deterministic, environment-independent inventory. The metadata below describes
/// transport-wide conditions, never a second list of command/operation policies.
pub fn command_inventory() -> Value {
    let mut inventory = wire_manifest();
    inventory["browserMediaType"] = json!(protocol::browser_api_media_type());
    inventory["contractId"] = json!(protocol::contract_id());
    inventory["applicationVersion"] = json!(protocol::application_version());
    inventory
}

// No version of the product, paths, timestamps or generated digest in its own input.
pub(in crate::server) fn wire_manifest() -> Value {
    let rows: Vec<_> = registrations(COMMANDS)
        .into_iter()
        .map(|((name, operation), entry)| entry.describe(name, operation))
        .collect();
    json!({
        "schema": 1,
        "apiMajor": protocol::API_MAJOR,
        "inputs": input::schemas(),
        "settingsRequired": input::settings_required(),
        "settingsCommit": ["preferences", "modelChangeIfAny", "admittedReceipt"],
        "composerPoll": {"cursor": "ConsumedEventCount", "initial": 0, "scope": ["instance", "commandId"]},
        "controls": crate::api_contract::control_forms(),
        "errors": crate::api_contract::error_contract(),
        "modelRoles": crate::model::ModelRole::ALL,
        "thinkingLevels": crate::model::Config::THINKING_LEVELS,
        "envelope": {
            "request": {"uniqueKeys":true, "compact":"boolean", "detail":"metadata"},
            "success": {"status":200, "fields":["result"]},
            "failure": {"fields":["error","errorInfo"]},
            "plannerEvents":["run_started","route_decision","graph_preview","planner","complete","error"]
        },
        "limits": {
            "maxRequestBytes": protocol::MAX_REQUEST_BYTES,
            "maxTerminalStreamBytes": protocol::MAX_TERMINAL_STREAM_BYTES,
        },
        "method": "POST",
        "pathPrefix": "/api/",
        "defaultOperation": "",
        "workbenchSession": {
            "identity": ["workbenchSessionId", "sessionBinding"],
            "open": "AllocateBeforeHostStartup",
            "select": "RotateBindingAfterHostReady",
            "homeInstance": "workbenchSessionId",
            "openingTicket": "SinglePreparedInput"
        },
        "plannerTurn": {
            "new": "NewRun",
            "workbench": ["workbenchSessionId", "sessionBinding", "mode"],
            "openingTicket": "WorkbenchOnly",
            "revisionRunId": "ExistingRun",
            "admission": ["runId", "planningId"],
            "success": ["complete.snapshot", "jsonReplay.result.snapshot"]
        },
        "queueAction": {
            "requestId": "CanonicalUuid",
            "final": ["snapshot", "messages"],
            "scopeFields": composer::QUEUE_SCOPE_FIELDS,
            "stoppedDrain": {"pending": true}
        },
        "identity": {
            "writeCorrelation": "X-Pi-N-Request-Id: CanonicalUuid",
            "connectionToken": {
                "header": "X-Pi-N-Operation",
                "token": "epoch:timestampMs:uuid",
                "httpRetentionApplies": "OnlyWithAdmittedToken"
            },
            "businessRequestId": {
                "field": "requestId",
                "requires": "CanonicalUuid",
                "businessRetention": "FinalOnly",
                "cachePending": false
            }
        },
        "retention": {
            "windowMs": api_transport::RETENTION_MS,
            "capacity": api_transport::MAX_RECEIPTS,
            "fullResponse": "MemoryWithinBudget",
            "MemoryOnly": "ProcessLocal",
            "Journal": "CompactEvidence",
            "Cleanup": "CompactEvidenceSurvivesOwnPurge"
        },
        "recovery": {
            "scope": "AutomaticTransportRecovery",
            "statusCommand": "operation_status",
            "lookupKey": "operationId",
            "redispatchReservationOnlyIf": {
                "state": "not_dispatched",
                "cause": "RunLookupBusyBeforeDispatch",
                "same": ["epoch", "port", "command", "body"],
                "unexpired": true
            },
            "previousEpoch": "LookupOnly",
            "missingOrUnknown": "NeverRedispatch",
            "protocolMismatch": "Stop",
            "truncatedJson409": "OnlyOriginalDispatchAndMatching409",
            "compactSuccess": {
                "snapshot": "ReadReceiptRun",
                "bootstrap": "ReadDefaultsAndOriginalRunOrDetachedHome",
                "planner": "BindReceiptAttemptAndReadReceiptRun",
                "withoutProjection": "CompletedWithoutReconstructedResult"
            }
        },
        "retry": {
            "Read": {"on": ["DesktopPortChanged", "RetryableRunLookupBusy"], "action": "RetryRead"},
            "EpochProbe": {"action": "SharedHandshakeNoAutomaticRetry"},
            "ReceiptRead": {
                "on": ["TransientTransport", "TransientServerErrorForPlannerOnly"],
                "action": "CallerBackoffOnly"
            },
            "ResumeFromCursors": {"on": ["StreamEnded"], "action": "ResumeTerminalSessionCursors"},
            "StatusOnly": {"on": ["LostReplyWithToken"], "action": "LookupOnly"},
            "PlannerStatusOnly": {
                "on": ["LostStreamWithToken"], "action": "LookupOnly",
                "followPending": true, "stopOnInterrupted": true
            },
            "RecoverWithdrawalOnly": {
                "on": ["UnknownOutcome", "Timeout", "CompletedWithoutResult", "ServerError"],
                "action": "recover_withdrawal", "sameRequestIdAndScope": true
            },
            "SameWithdrawalLookup": {
                "on": ["TransientReadError", "UnknownOutcome"],
                "action": "RetryLookupWithoutPiCommand", "sameRequestIdAndScope": true
            },
            "SameStoppedQueuePoll": {
                "on": ["Pending", "TransientReadError", "UnknownWithLostFetchReply"],
                "action": "Poll", "sameRequestIdAndScope": true
            }
        },
        "commands": rows
    })
}

#[cfg(test)]
mod tests;
