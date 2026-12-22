//! Planner input belongs to one attempt, even across registration and abort waits.
use super::*;
use crate::engine::PlannerRegistration;
use std::time::{Duration, Instant};

fn changed() -> ApiError {
    ApiError::conflict("Planner attempt changed; reload this conversation before sending")
}

/// Called under the Run lock, after checking the Run and any durable receipt.
/// None is the startup window for this attempt only, never a different process.
pub(in crate::server) fn live_planner(
    service: &Service,
    runtime: &Runtime,
    planning_id: &str,
) -> ApiResult<Option<PlannerRegistration>> {
    let state = &runtime.state;
    let published = active_planning_id(runtime)?;
    if published.as_deref().is_some_and(|id| id != planning_id) {
        return Err(changed());
    }
    let active = service.planning.load(Ordering::SeqCst);
    let Some(summary) = state.planning.as_ref().filter(|p| {
        p.planning_id == planning_id && state.planning_id.as_deref() == Some(planning_id)
    }) else {
        // A revision can publish run_started before PlannerWorkspaceSelected
        // replaces the settled summary. Never wait past a different live turn.
        let running = state.planning.as_ref().and_then(|p| p.status.as_deref()) == Some("running");
        if active && !running && published.as_deref() == Some(planning_id) {
            return Ok(None);
        }
        return Err(changed());
    };
    let other_run = |id: &str| id != state.run_id;
    if summary.run_id.as_deref().is_some_and(other_run) || runtime.is_serial() {
        return Err(changed());
    }
    if !active || summary.status.as_deref() != Some("running") {
        return Err(ApiError::planner_inactive());
    }
    check_planning_cancelled(&state.run_id).map_err(ApiError::conflict)?;
    let registration =
        crate::engine::planner_registration(&state.run_id).map_err(ApiError::internal)?;
    if registration.as_ref().is_some_and(|rpc| {
        rpc.planning_id.as_deref() != Some(planning_id)
            || rpc.revision_run_id.as_deref().is_some_and(other_run)
    }) {
        return Err(changed());
    }
    Ok(registration)
}

impl Input {
    /// The request ID is unique across Planner attempts in a Run, not across
    /// roles. Replay the original submission and all its existing status events.
    fn planner_recorded(&self, state: &Snapshot, plan: &str) -> ApiResult<bool> {
        let mut recorded = false;
        for event in &state.events {
            let EventKind::PlannerSteerSubmitted {
                planning_id,
                request_id,
                instruction,
                images,
                ..
            } = &event.kind
            else {
                continue;
            };
            if request_id != &self.request_id {
                continue;
            }
            if recorded || planning_id != plan || !self.matches(instruction, images.as_deref()) {
                return Err(ApiError::conflict(
                    "Planner steer request ID was already used for another attempt or message",
                ));
            }
            recorded = true;
        }
        Ok(recorded)
    }

    pub(super) fn send_planner(self, service: &Arc<Service>, plan: String) -> ApiResult<Snapshot> {
        let deadline = Instant::now() + Duration::from_secs(8);
        let bound = loop {
            let runtime = self.runtime(service)?;
            if self.planner_recorded(&runtime.state, &plan)? {
                return Ok(runtime.state.clone());
            }
            if let Some(rpc) = live_planner(service, &runtime, &plan)? {
                break rpc;
            }
            if Instant::now() >= deadline {
                return Err(ApiError::planner_inactive());
            }
            drop(runtime);
            #[cfg(all(test, feature = "fixture"))]
            crate::server::planner_steer_tests::delayed::checkpoint(false);
            thread::sleep(Duration::from_millis(100));
        };
        #[cfg(all(test, feature = "fixture"))]
        crate::server::planner_steer_tests::delayed::checkpoint(true);

        self.submit_planner(service, plan, &bound)
    }

    fn submit_planner(
        self,
        service: &Arc<Service>,
        plan: String,
        bound: &PlannerRegistration,
    ) -> ApiResult<Snapshot> {
        let claim = || InputSlot::planner(bound, &self.request_id)
            .map_err(ApiError::conflict)?.ok_or_else(changed);
        let slot = if self.interrupt() {
            bound.interrupt_then(|| Ok(claim()))
        } else {
            Ok(claim())
        };
        let mut runtime = self.runtime(service)?;
        if self.planner_recorded(&runtime.state, &plan)? {
            return Ok(runtime.state.clone());
        }
        let current = live_planner(service, &runtime, &plan)?.ok_or_else(changed)?;
        if &current != bound {
            return Err(changed());
        }

        // An abort refusal must not prepare images or consume the rework note.
        let mut events = Vec::new();
        let reservation = match slot {
            Ok(slot) => Ok(self.prepare_planner(&runtime, bound, slot?, &mut events)?),
            Err(error) => Err(error),
        };
        events.push(EventKind::PlannerSteerSubmitted {
            receipt_in_metadata: true,
            planning_id: plan,
            request_id: self.request_id,
            instruction: self.instruction,
            images: self.images,
        });
        receipts::submit(service, &mut runtime, events, reservation)
    }

    fn prepare_planner(
        &self,
        runtime: &Runtime,
        bound: &PlannerRegistration,
        slot: InputSlot,
        events: &mut Vec<EventKind>,
    ) -> ApiResult<Reservation> {
        let command = self.instruction.starts_with('/') && !self.literal_slash;
        let inject_note = !command
            && planner_rework_note_pending(&runtime.state, bound.revision_run_id.as_deref());
        let mut message = self.instruction.clone();
        if let Some(images) = self.images.as_deref().filter(|_| !command) {
            if Uuid::parse_str(&self.run_id).is_ok() {
                runtime.store.remember_cleanup_targets(
                    &self.run_id,
                    &BTreeSet::from([crate::cleanup::Target::data(
                        crate::attachment_inputs::BUCKET,
                        &self.run_id,
                    )]),
                )?;
            }
            let stored =
                crate::attachment_inputs::store_run_images(&runtime.root, &self.run_id, images)?;
            message = crate::attachment_inputs::prepend_mentions(&stored, &message);
        }
        if inject_note {
            message = planner_followup_prompt_text(&message, &runtime.state, true);
            events.push(EventKind::PlannerReworkNoteInjected);
        }
        Ok(self.queued(slot, &message))
    }
}

/// Simulate the gap between binding (or abort) and the final Run lock. The
/// replacement even advertises the same planning ID, but it is a new process.
#[cfg(all(test, feature = "fixture"))]
#[test]
fn planner_replaced_instance_is_rejected_before_image_preparation() {
    use crate::engine::mailbox::closed_input;

    let (_temp, service, _, run, plan) = crate::server::planner_steer_tests::setup();
    let request = serde_json::from_value(serde_json::json!({
        "action":"interrupt_steer_planner", "runId":run, "planningId":plan,
        "requestId":Uuid::new_v4(), "instruction":"inspect",
        "images":[{"mimeType":"image/png","data":"eA=="}],
    }))
    .unwrap();
    let input = Input::normalize(request).unwrap();
    let (bound, count) = {
        let _first = closed_input(plan.clone(), Some(run.clone()));
        let rt = service.runtime.lock().unwrap();
        (
            live_planner(&service, &rt, &plan).unwrap().unwrap(),
            rt.state.events.len(),
        )
    };
    let _replacement = closed_input(plan.clone(), Some(run.clone()));
    let error = input.submit_planner(&service, plan, &bound).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.events.len(), count);
    assert!(!rt
        .root
        .join(crate::attachment_inputs::BUCKET)
        .join(run)
        .exists());
}
