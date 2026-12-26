//! Scheduling commands have an explicit owner. Decode wire fields once,
//! before waiting on a lock, then use the same typed action to check
//! the observed history and to apply the transition under the Run lock.
use super::*;

#[derive(Clone, Copy)]
enum Transition<'a> {
    Approve(i64),
    Reject(i64),
    Pause,
    Recover(RecoveryAction<'a>, i64),
}

impl<'a> Transition<'a> {
    fn decode(request: &'a ControlRequest) -> ApiResult<(&'a str, Self)> {
        use ControlAction::*;
        let owner = request
            .run_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| ApiError::invalid("Missing Run identity"))?;
        if request.execution_id.is_some() || request.planning_id.is_some() {
            return Err(ApiError::invalid("Inconsistent control owner"));
        }
        let node = request.node.as_deref();
        let command = match (
            request.action,
            request.draft_sequence,
            request.recovery_sequence,
            node,
        ) {
            (Approve, Some(seen), None, None) => Self::Approve(seen),
            (Reject, Some(seen), None, None) => Self::Reject(seen),
            (Pause, None, None, None) => Self::Pause,
            (Resume, None, Some(seen), None) => Self::Recover(RecoveryAction::Run, seen),
            (ResumeAfterIntervention, None, Some(seen), None) => {
                Self::Recover(RecoveryAction::AfterIntervention, seen)
            }
            (RetryPublication, None, Some(seen), None) => {
                Self::Recover(RecoveryAction::Publication, seen)
            }
            (ResumeNode, None, Some(seen), Some(name)) if !name.is_empty() => {
                Self::Recover(RecoveryAction::ResumeNode(name), seen)
            }
            (Resolve, None, Some(seen), Some(name)) if !name.is_empty() => {
                Self::Recover(RecoveryAction::Resolve(name), seen)
            }
            _ => {
                return Err(ApiError::invalid(
                    "Missing or inconsistent control version or target",
                ))
            }
        };
        Ok((owner, command))
    }

    fn check_busy(self, service: &Service) -> ApiResult<()> {
        let concurrent = matches!(
            self,
            Self::Pause | Self::Recover(RecoveryAction::Run | RecoveryAction::AfterIntervention, _)
        );
        if !concurrent && service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        if matches!(self, Self::Recover(RecoveryAction::Resolve(_), _))
            && service.driving.load(Ordering::SeqCst)
        {
            return Err(ApiError::conflict(
                "Wait for active executions to finish before resolving",
            ));
        }
        Ok(())
    }
}

impl RecoveryAction<'_> {
    /// Shared by workbench controls, Hooks and the private Compile adapter.
    /// The caller holds the Run lock and owns the subsequent driver wakeup.
    pub(in crate::server) fn apply(
        self,
        runtime: &mut Runtime,
        service: &Service,
        owner: &str,
        seen: i64,
    ) -> ApiResult<()> {
        if runtime.state.run_id != owner
            || !RunDecision::Recovery(self).is_current(&runtime.state, seen)
        {
            return Err(ApiError::conflict(
                "Recovery target changed; reload and review before continuing",
            ));
        }
        if self == Self::Publication
            && service.driving.load(Ordering::SeqCst)
            && !runtime.can_overlap_publication_retry()
        {
            return Err(ApiError::conflict(
                "Wait for active executions to finish before retrying publication",
            ));
        }
        match self {
            Self::Run => {
                if let Some(request) = runtime.state.planner_projection().recheck_request() {
                    if service.planning.load(Ordering::SeqCst)
                        || !RunDecision::PlannerContinuation.is_current(&runtime.state, seen) {
                        return Err(ApiError::conflict("Review target changed. Reload before continuing."));
                    }
                    runtime.emit(request)?;
                } else {
                    runtime.pause(false)?;
                }
            }
            Self::AfterIntervention => runtime.resume_after_intervention()?,
            Self::ResumeNode(node) => runtime.resume_node(node)?,
            Self::Resolve(node) => runtime.resolved(node)?,
            Self::Publication => runtime.retry_publication()?,
        }
        Ok(())
    }
}

pub(super) fn dispatch(request: &ControlRequest, service: &Arc<Service>) -> ApiResult<Snapshot> {
    let (owner, command) = Transition::decode(request)?;
    command.check_busy(service)?;
    let mut runtime = service.runtime.lock()?;
    if runtime.state.run_id != owner {
        return Err(ApiError::conflict(
            "Run changed; reload this conversation before controlling it",
        ));
    }
    command.check_busy(service)?;
    match command {
        Transition::Approve(seen) => {
            // Capture before waiting on the source lock. Approval checks
            // the same identity again after reacquiring the Run lock.
            let draft = PendingDraft::reviewed(&runtime.state, seen)?;
            drop(runtime);
            let snapshot = draft.approve_manually(service)?;
            drive(service.clone());
            Ok(snapshot)
        }
        Transition::Reject(seen) => {
            PendingDraft::reviewed(&runtime.state, seen)?;
            runtime.emit(EventKind::Rejected)?;
            Ok(runtime.state.clone())
        }
        Transition::Pause => {
            runtime.pause(true)?;
            stop_node_executions(&mut runtime, None)?;
            Ok(runtime.state.clone())
        }
        Transition::Recover(action, seen) => {
            action.apply(&mut runtime, service, owner, seen)?;
            let snapshot = runtime.state.clone();
            drop(runtime);
            drive(service.clone());
            Ok(snapshot)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn graph_controls_require_their_own_version_and_owner() {
        for (action, version, node) in [
            ("approve", "draftSequence", None),
            ("reject", "draftSequence", None),
            ("resume", "recoverySequence", None),
            ("resume_node", "recoverySequence", Some("worker")),
            ("resolve", "recoverySequence", Some("worker")),
            ("resume_after_intervention", "recoverySequence", None),
            ("retry_publication", "recoverySequence", None),
        ] {
            let valid = json!({"action":action, "runId":"r", (version):1, "node":node});
            let parse = |value| {
                let request: ControlRequest = serde_json::from_value(value).unwrap();
                Transition::decode(&request)
                    .map(|_| ())
                    .err()
                    .map(|e| e.code)
            };
            assert_eq!(parse(valid.clone()), None);
            for (field, value) in [
                ("runId", json!(null)),
                ("runId", json!(" ")),
                ("executionId", json!("other")),
                ("planningId", json!("other")),
                (version, json!(null)),
                (
                    if version == "draftSequence" {
                        "recoverySequence"
                    } else {
                        "draftSequence"
                    },
                    json!(1),
                ),
                (
                    "node",
                    if node.is_some() {
                        json!(null)
                    } else {
                        json!("other")
                    },
                ),
            ] {
                let mut invalid = valid.clone();
                invalid[field] = value;
                assert_eq!(
                    parse(invalid),
                    Some(ErrorCode::InvalidRequest),
                    "{action} {field}"
                );
            }
        }
    }
}
