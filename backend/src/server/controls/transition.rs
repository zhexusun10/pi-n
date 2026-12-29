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
        if request.execution_id.is_some() || request.planning_id.is_some()
            || request.direct_start_index.is_some() || request.direct_start_sequence.is_some()
            || request.draft_sequence.or(request.recovery_sequence).is_some_and(|v| v <= 0)
        {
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
    #[cfg(not(feature = "fixture"))]
    pub(in crate::server) fn apply(
        self,
        runtime: &mut Runtime,
        service: &Service,
        owner: &str,
        seen: i64,
    ) -> ApiResult<()> {
        let events = self.prepare(runtime, service, owner, seen, |_| Ok(()))?;
        runtime.emit_outputs(events)?;
        Ok(())
    }

    fn prepare(
        self,
        runtime: &mut Runtime,
        service: &Service,
        owner: &str,
        seen: i64,
        before_resolution: impl FnOnce(&Runtime) -> ApiResult<()>,
    ) -> ApiResult<Vec<EventKind>> {
        if !runtime.state.observed(owner, seen)
            || !RunDecision::Recovery(self).is_current(&runtime.state, seen)
        {
            return Err(ApiError::conflict(
                "Recovery target changed; reload and review before continuing",
            ));
        }
        self.prepare_observed(runtime, service, seen, before_resolution)
    }

    /// Validate the original cursor against the journal before evaluating
    /// actions on a tentative interrupted-worker projection.
    fn prepare_observed(
        self,
        runtime: &mut Runtime,
        service: &Service,
        seen: i64,
        before_resolution: impl FnOnce(&Runtime) -> ApiResult<()>,
    ) -> ApiResult<Vec<EventKind>> {
        Transition::Recover(self, seen).check_busy(service)?;
        if runtime.state.is_direct() && runtime.state.can_resume_node("task")
            && matches!(self, Self::Run | Self::AfterIntervention | Self::ResumeNode("task"))
        {
            // An AfterIntervention release can have no interrupted roots.
            // It must still refuse a failed native input whose grant was lost.
            runtime.check_opening_recovery("task", false).map_err(ApiError::conflict)?;
            runtime.check_direct_delivery().map_err(ApiError::conflict)?;
        }
        let state = &runtime.state;
        let unavailable = || ApiError::conflict("This recovery is no longer available");
        Ok(match self {
            Self::Run => {
                let view = state.run_projection();
                if !view.capabilities.resume.allowed {
                    return Err(unavailable());
                }
                runtime.pause_events(false).map_err(ApiError::conflict)?
            }
            Self::AfterIntervention => {
                if !state.paused || !state.run_projection().capabilities.resume.allowed {
                    return Err(unavailable());
                }
                runtime.intervention_resume_events().map_err(ApiError::conflict)?
            }
            // Runtime checks the same indexed node hint plus physical
            // workspace ownership. Don't build the whole projection twice.
            Self::ResumeNode(node) => runtime.resume_node_events(node).map_err(ApiError::conflict)?,
            Self::Resolve(node) => {
                let resolve = runtime.prepare_resolution(node).map_err(ApiError::conflict)?;
                before_resolution(runtime)?;
                resolve()?
            }
            Self::Publication => {
                if !state.run_projection().capabilities.retry_publication.allowed {
                    return Err(unavailable());
                }
                if service.driving.load(Ordering::SeqCst) && !runtime.can_overlap_publication_retry() {
                    return Err(ApiError::conflict(
                        "Wait for active executions to finish before retrying publication",
                    ));
                }
                runtime.publication_retry_events()?
            }
        })
    }
}

impl RunCommand<'_> {
    pub(super) fn transition(mut self, request: &ControlRequest) -> ApiResult<CapturedSnapshot> {
        let (owner, action) = Transition::decode(request)?;
        let mut runtime = self.acquire_owner(Some(owner), |service| action.check_busy(service))?;
        if runtime.replayed_interruption() {
            let Transition::Recover(recovery @ (RecoveryAction::Run | RecoveryAction::ResumeNode(_)), seen) = action
            else { return Err(ApiError::conflict("Select or resume the interrupted Run before making changes")) };
            if self.service.driving.load(Ordering::SeqCst) || self.service.planning.load(Ordering::SeqCst)
                || !runtime.observed_interruption(owner, seen)
                || !RunDecision::Recovery(recovery).is_current(&runtime.state, seen)
                || matches!(recovery, RecoveryAction::ResumeNode(node) if !runtime.state.nodes.contains_key(node))
            {
                return Err(ApiError::conflict("The interrupted Run or recovery target changed"));
            }
            let Some((mut draft, mut events)) = runtime.worker_recovery_plan().map_err(ApiError::internal)?
            else { return Err(ApiError::conflict("Select this Run to verify its interrupted workspace")) };
            let resume = recovery.prepare_observed(&mut draft, self.service, seen, |_| {
                Err(ApiError::conflict("Unexpected workspace change during recovery"))
            })?;
            runtime.seal_recovery_terminals(&mut events).map_err(ApiError::internal)?;
            events.extend(resume);
            // Recovery evidence, the authorized release and HTTP receipt form
            // one batch. Even a failed final insert leaves the old Run intact.
            return self.publish(runtime, events, AfterCommit::Drive);
        }
        match action {
            Transition::Approve(seen) => {
                // Approval releases the Run while waiting for the source lock.
                // The draft is checked again before publishing the whole batch.
                let draft = PendingDraft::reviewed(&runtime.state, seen)?;
                if !draft.approvable {
                    return Err(ApiError::conflict("This plan is no longer approvable"));
                }
                drop(runtime);
                let service = self.service;
                draft.approve_manually(service, |runtime| {
                    self.commit(runtime, runtime.approval_events()?)
                })
            }
            Transition::Reject(seen) => {
                PendingDraft::reviewed(&runtime.state, seen)?;
                self.publish(runtime, vec![EventKind::Rejected], AfterCommit::Return)
            }
            Transition::Pause => {
                // A user can take over an internal Planner drain pause.
                // Its new scheduling event prevents the revision's automatic
                // release; it must not bypass any other pause blocker.
                let state = &runtime.state;
                let take_over = self.service.planning.load(Ordering::SeqCst)
                    && state.has_version() && state.phase == RunPhase::Paused
                    && !state.stop_requested && state.pause_blocker(true).is_none();
                if !state.run_projection().capabilities.pause.allowed && !take_over {
                    return Err(ApiError::conflict("This Run cannot be paused"));
                }
                let events = runtime.pause_events(true)?;
                self.stop_workers(runtime, events, None, false)
            }
            Transition::Recover(action, seen) => {
                let events = action.prepare(&mut runtime, self.service, owner, seen,
                    |runtime| self.intent(runtime, ExternalEffect::ResolveWorkspace))?;
                self.publish(runtime, events, AfterCommit::Drive)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn two_windows_cannot_commit_the_same_draft_or_release_another_pause() {
        use crate::server::service_responsiveness_tests::primary;
        let root = tempfile::tempdir().unwrap();
        let service = primary(root.path());
        let mut rt = service.runtime.lock().unwrap();
        let graph = serde_json::from_value(json!({"nodes":[{"id":"task","task":"work"}],"edges":[]})).unwrap();
        let config = serde_json::from_value(json!({"repository":root.path(),"model":"test/model"})).unwrap();
        rt.create(graph, config).unwrap();
        rt.set_route("graph").unwrap();
        let owner = rt.state.run_id.clone();
        let draft = rt.state.approval_sequence().unwrap();
        let saved = PendingDraft::capture(&rt.state).unwrap();
        rt.emit(EventKind::ConversationRenamed { title: "view".into() }).unwrap();
        assert!(rt.state.event_cursor() > draft);
        assert!(PendingDraft::reviewed(&rt.state, draft).is_ok());
        assert!(PendingDraft::reviewed(&rt.state, rt.state.event_cursor()).is_err());
        drop(rt);

        let decide = |run: &str, action: &str| {
            let request = serde_json::from_value(json!({
                "action":action, "runId":run, "draftSequence":draft
            })).unwrap();
            RunCommand::new(&service, None).transition(&request).map(CapturedSnapshot::into_state)
        };
        assert_eq!(decide("other", "reject").unwrap_err().code, ErrorCode::Conflict);
        let rejected = decide(&owner, "reject").unwrap();
        assert_eq!(decide(&owner, "approve").unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(decide(&owner, "reject").unwrap_err().code, ErrorCode::Conflict);
        assert!(saved.approve_if_enabled(&service).unwrap().is_none());
        let mut rt = service.runtime.lock().unwrap();
        assert_eq!(rt.store.load(&owner).unwrap().event_cursor(), rejected.event_cursor());

        rt.emit(EventKind::DraftEdited {
            graph: rejected.mode.compile_view().graph.clone(), config: rejected.mode.compile_view().config.clone().unwrap(), invalidated: Some(vec![]),
        }).unwrap();
        assert!(PendingDraft::reviewed(&rt.state, draft).is_err());
        rt.emit(EventKind::Approved { base: "base".into() }).unwrap();
        rt.emit(EventKind::Paused { paused: true }).unwrap();
        let seen = rt.state.event_cursor();
        rt.emit(EventKind::ConversationRenamed { title: "still paused".into() }).unwrap();
        let prepare = |rt: &mut Runtime, run: &str, version| {
            RecoveryAction::Run.prepare(rt, &service, run, version, |_| panic!("unexpected Git intent"))
        };
        assert!(prepare(&mut rt, "other", seen).is_err());
        assert!(prepare(&mut rt, &owner, seen + 99).is_err());
        let resume = prepare(&mut rt, &owner, seen).unwrap();
        rt.emit_outputs(resume).unwrap();
        let committed = rt.state.event_cursor();
        assert!(prepare(&mut rt, &owner, seen).is_err());
        assert!(prepare(&mut rt, &owner, committed).is_err(), "no recovery root");
        rt.emit(EventKind::Paused { paused: true }).unwrap();
        assert!(prepare(&mut rt, &owner, seen).is_err());
        let replay = rt.store.load(&owner).unwrap();
        assert!(replay.paused);
        assert_eq!(replay.event_cursor(), rt.state.event_cursor());
    }

    #[test]
    fn resume_never_reopens_a_review_after_a_followup() {
        let root = tempfile::tempdir().unwrap();
        let service = crate::server::service_responsiveness_tests::primary(root.path());
        let mut rt = service.runtime.lock().unwrap();
        rt.create(
            serde_json::from_value(json!({"nodes":[{"id":"task","task":"work"}],"edges":[]})).unwrap(),
            serde_json::from_value(json!({
                "repository":root.path(), "model":"test/model", "postTaskReview":true
            })).unwrap(),
        ).unwrap();
        rt.set_route("graph").unwrap();
        let owner = rt.state.run_id.clone();
        rt.emit_outputs(vec![
            EventKind::Approved { base: "base".into() },
            EventKind::Started {
                execution: serde_json::from_value(json!({
                    "id":"e","node":"task","sessionId":"e","attempt":1,"revision":1,
                    "worktree":"project","before":"base","status":"running","startedAt":1
                })).unwrap(),
                message_sequences: None, fresh_restart: false,
            },
            EventKind::Finished {
                execution_id: "e".into(), head: "result".into(), output: String::new(),
                output_bytes: 0, metrics: None,
            },
            EventKind::Settled,
        ]).unwrap();
        let pending = rt.state.event_cursor();
        rt.take_shared_workspace_review().unwrap().unwrap();
        rt.emit(EventKind::GraphRevised {
            graph: None, planning_id: "answer".into(), invalidated: vec![], source_head: None,
            planning: PlanningSummary {
                planning_id: "answer".into(), run_id: Some(owner.clone()),
                status: Some("success".into()), ..Default::default()
            },
        }).unwrap();
        let seen = rt.state.event_cursor();
        let prepare = |rt: &mut Runtime, version| {
            RecoveryAction::Run.prepare(rt, &service, &owner, version, |_| panic!("unexpected Git intent"))
        };
        assert!(prepare(&mut rt, pending).is_err());
        service.planning.store(true, Ordering::SeqCst);
        assert!(prepare(&mut rt, seen).is_err());
        service.planning.store(false, Ordering::SeqCst);
        assert_eq!(rt.state.event_cursor(), seen);
        assert!(prepare(&mut rt, seen).is_err());
        assert!(rt.pending_review().is_none());
        assert_eq!(rt.state.event_cursor(), seen);
    }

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
                (version, json!(0)),
                (version, json!(-1)),
                ("directStartIndex", json!(0)),
                ("directStartSequence", json!(1)),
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
