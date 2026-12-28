//! HTTP operation evidence and wire errors stay outside Planner execution.
use super::{error_response, ReceiptGuard};
use crate::server::{
    planning_turn::{AdmissionJournal, CommitStart, TurnFailure, TurnRequest, TurnTarget},
    receipt_owner, ApiError, ApiResult, CapturedSnapshot, PlannerCallbacks, PlanningSummary,
    Service,
};
use serde_json::Value;
use std::{path::Path, sync::Arc};

impl AdmissionJournal for ReceiptGuard {
    fn authorize_turn(&self, service: &Arc<Service>) -> ApiResult<()> {
        self.authorize(&receipt_owner(service)?, "plan_goal_stream")
    }

    fn commit_initial(
        &mut self,
        root: &Path,
        source: Option<&str>,
        run: &str,
        planning: &str,
        commit: CommitStart<'_>,
    ) -> ApiResult<()> {
        self.commit_planning(root, source, run, planning, commit)
    }

    fn publish_existing(&mut self, run: &str, planning: &str) {
        self.planner_started(run, planning);
    }
}

pub(in crate::server) fn planning_error(
    failure: TurnFailure,
) -> (ApiError, Option<Box<PlanningSummary>>) {
    match failure {
        TurnFailure::Rejected(error) => (error.before_planning_admission(), None),
        TurnFailure::Failed { error, summary } => (error, Some(summary)),
    }
}

pub(in crate::server) fn planning_error_response(
    failure: TurnFailure,
    request_id: &str,
) -> (u16, Value) {
    let (error, summary) = planning_error(failure);
    let (status, mut body) = error_response(error, request_id);
    if let Some(summary) = summary {
        body["planningId"] = serde_json::json!(summary.planning_id);
        body["summary"] = serde_json::json!(crate::snapshot_view::planner_summary(&summary));
    }
    (status, body)
}

pub(in crate::server) fn plan_opening(
    body: &Value,
    service: &Arc<Service>,
) -> ApiResult<CapturedSnapshot> {
    let input = TurnRequest::decode(body).map_err(ApiError::invalid)?;
    if !matches!(
        input.target,
        TurnTarget::New {
            workbench: None,
            ..
        }
    ) {
        return Err(ApiError::invalid(
            "Use plan_goal_stream for a targeted Planner turn",
        ));
    }
    input
        .submit(
            service,
            PlannerCallbacks {
                started: &mut |_, _| {},
                route: &mut |_| {},
                line: &mut |_| {},
                preview: None,
            },
        )
        .map_err(|failure| planning_error(failure).0)
}
