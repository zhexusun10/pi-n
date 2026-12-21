//! Live and queued message delivery. Check durable receipts before re-dispatch.
use super::*;

fn planner_steer_recorded(
    state: &Snapshot,
    id: Option<&str>,
    text: &str,
    images: &Option<Vec<ImageAttachment>>,
) -> ApiResult<bool> {
    let Some(id) = id else { return Ok(false) };
    let Some((saved, attachments)) =
        state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::PlannerSteerSubmitted {
                    request_id,
                    instruction,
                    images,
                    ..
                } if request_id == id => Some((instruction, images)),
                _ => None,
            })
    else {
        return Ok(false);
    };
    if saved != text.trim()
        || attachments.as_ref().filter(|items| !items.is_empty())
            != images.as_ref().filter(|items| !items.is_empty())
    {
        return Err(ApiError::conflict(
            "Planner steer request ID was already used for another message",
        ));
    }
    Ok(true)
}

fn node_steer_recorded(
    state: &Snapshot,
    request_id: Option<&str>,
    node: Option<&str>,
    execution_id: Option<&str>,
    instruction: Option<&str>,
    images: &Option<Vec<crate::model::ImageAttachment>>,
) -> ApiResult<bool> {
    let Some(id) = request_id else {
        return Ok(false);
    };
    let Some(existing) = state.events.iter().find_map(|event| match &event.kind {
        EventKind::Steered {
            request_id: Some(request_id),
            execution_id,
            node,
            instruction,
            images,
        } if request_id == id => Some((Some(execution_id), node, instruction, images)),
        EventKind::NodeMessaged {
            request_id: Some(request_id),
            node,
            instruction,
            images,
            queued: true,
            ..
        }
        | EventKind::Invalidated {
            request_id: Some(request_id),
            target: node,
            instruction,
            images,
            human: true,
            ..
        } if request_id == id => Some((None, node, instruction, images)),
        _ => None,
    }) else {
        return Ok(false);
    };
    let normalized_images = images.as_ref().filter(|items| !items.is_empty());
    if node != Some(existing.1.as_str())
        || instruction.map(str::trim) != Some(existing.2.as_str())
        || execution_id
            .is_some_and(|execution_id| existing.0.is_some_and(|bound| execution_id != bound))
        || existing.3.as_ref().filter(|items| !items.is_empty()) != normalized_images
    {
        return Err(ApiError::conflict(
            "Steer request ID was already used for another message",
        ));
    }
    if let Some((DeliveryStatus::Failed, error)) =
        state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::NodeSteerStatus {
                    execution_id,
                    request_id,
                    status,
                    error,
                } if request_id == id && existing.0 == Some(execution_id) => Some((*status, error)),
                _ => None,
            })
    {
        return Err(ApiError::conflict(
            error
                .clone()
                .unwrap_or_else(|| "Pi rejected this message".into()),
        ));
    }
    Ok(true)
}

impl ControlRequest {
    pub(super) fn interrupt(mut self, service: &Arc<Service>, planner: bool) -> ApiResult<Snapshot> {
        // An explicit interrupt always takes priority over the composer's queue preference.
        self.streaming_behavior = None;
        let Self {
            node,
            instruction,
            run_id,
            execution_id,
            request_id,
            ..
        } = &self;
        let instruction = instruction
            .as_deref()
            .filter(|text| crate::model::has_message_content(text, self.images.as_deref()))
            .ok_or("Enter a message before interrupting")?;
        let run = run_id.as_deref().ok_or("Missing Run identity")?;

        if request_id.as_deref().is_some_and(|id| {
            Uuid::parse_str(id)
                .map(|uuid| uuid.to_string() != id)
                .unwrap_or(true)
        }) {
            return Err("Invalid steer request ID".into());
        }
        let target = {
            let runtime = service.runtime.lock()?;
            if runtime.state.run_id != run {
                return Err(ApiError::conflict(
                    "Run changed; reload this conversation before controlling it",
                ));
            }
            // Resolve the same durable receipts as a normal send *before* abort.
            // A waiting node may have claimed this request since the first attempt.
            let recorded = if planner {
                planner_steer_recorded(
                    &runtime.state,
                    request_id.as_deref(),
                    instruction,
                    &self.images,
                )?
            } else {
                let execution_id = execution_id.as_deref().ok_or("Missing execution identity")?;
                node_steer_recorded(
                    &runtime.state,
                    request_id.as_deref(),
                    node.as_deref(),
                    Some(execution_id),
                    Some(instruction),
                    &self.images,
                )?
            };
            if recorded {
                return Ok(runtime.state.clone());
            }
            if planner {
                crate::engine::planner_registration(run)
                    .map_err(ApiError::internal)?
                    .ok_or_else(ApiError::planner_inactive)?
                    .id
            } else {
                runtime
                    .state
                    .executions
                    .iter()
                    .chain(&runtime.state.mergers)
                    .find(|execution| {
                        Some(&execution.id) == execution_id.as_ref()
                            && Some(&execution.node) == node.as_ref()
                            && execution.status == "running"
                    })
                    .map(|execution| execution.id.clone())
                    .ok_or("Node execution is no longer running")?
            }
        };
        crate::engine::composer::interrupt_then(&target, || {
            Ok(if planner {
                self.steer_planner(service)
            } else {
                self.steer_node(service)
            })
        })?
    }

    pub(super) fn steer_planner(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let Self {
            run_id,
            instruction,
            images,
            request_id,
            ..
        } = self;
        let planner_run = run_id.as_deref().ok_or("Missing Run identity")?;
        let instruction = instruction.ok_or("Enter a planning message")?;
        if !crate::model::has_message_content(&instruction, images.as_deref()) {
            return Err("Enter a planning message".into());
        }
        // An omitted list and an explicitly empty one are the same request;
        // normalizing keeps a retry with the same identity idempotent.
        let images = images.filter(|items| !items.is_empty());
        // Retries with the same identity never enqueue a second command, even
        // if the turn has already ended or the first HTTP response was lost.
        if let Some(id) = request_id.as_deref() {
            if Uuid::parse_str(id)
                .map(|uuid| uuid.to_string() != id)
                .unwrap_or(true)
            {
                return Err("Invalid Planner steer request ID".into());
            }
        }
        {
            let runtime = service.runtime.lock()?;
            if runtime.state.run_id != planner_run {
                return Err(ApiError::conflict("Run changed while steering Planner"));
            }
            if planner_steer_recorded(&runtime.state, request_id.as_deref(), &instruction, &images)?
            {
                return Ok(runtime.state.clone());
            }
        }
        if !service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::planner_inactive());
        }
        // A reconnected browser can steer while the replacement Planner is
        // still starting. Wait only for that short registration window; the
        // message is not a new planning request and must not be rejected just
        // because the Pi RPC entry is not visible yet.
        let wait_until = std::time::Instant::now() + std::time::Duration::from_secs(8);
        let active_run_id = loop {
            match crate::engine::planner_registration(planner_run).map_err(ApiError::internal)? {
                Some(planner) => break planner.revision_run_id,
                None if service.planning.load(Ordering::SeqCst)
                    && std::time::Instant::now() < wait_until =>
                {
                    thread::sleep(std::time::Duration::from_millis(100));
                    continue;
                }
                None => return Err(ApiError::planner_inactive()),
            }
        };
        let mut runtime = service.runtime.lock()?;
        if runtime.state.run_id != planner_run
            || active_run_id
                .as_ref()
                .is_some_and(|id| id != &runtime.state.run_id)
        {
            return Err(ApiError::conflict("Run changed while steering Planner"));
        }
        // Another HTTP retry may have passed the first check while waiting for
        // Planner registration. Recheck under the same lock used to enqueue.
        if planner_steer_recorded(&runtime.state, request_id.as_deref(), &instruction, &images)? {
            return Ok(runtime.state.clone());
        }
        let include_rework_note =
            planner_rework_note_pending(&runtime.state, active_run_id.as_deref());
        let trimmed_instruction = instruction.trim();
        let command = trimmed_instruction.starts_with('/') && !self.literal_slash.unwrap_or_default();
        let planner_instruction = if !command
            && images.as_deref().is_some_and(|imgs| !imgs.is_empty())
        {
            if Uuid::parse_str(planner_run).is_ok() {
                runtime.store.remember_cleanup_targets(
                    planner_run,
                    &std::collections::BTreeSet::from([crate::cleanup::Target::data(
                        crate::attachment_inputs::BUCKET,
                        planner_run,
                    )]),
                )?;
            }
            let stored_images = crate::attachment_inputs::store_run_images(
                &runtime.root,
                planner_run,
                images.as_deref().unwrap_or_default(),
            )?;
            crate::attachment_inputs::prepend_mentions(&stored_images, trimmed_instruction)
        } else {
            trimmed_instruction.to_string()
        };
        let inject_rework_note = include_rework_note && !command;
        let message = if inject_rework_note {
            planner_followup_prompt_text(&planner_instruction, &runtime.state, true)
        } else {
            planner_instruction
        };
        {
            let id = request_id.unwrap_or_else(|| Uuid::new_v4().to_string());
            let planning_id = runtime
                .state
                .planning
                .as_ref()
                .filter(|planning| planning.status.as_deref() == Some("running"))
                .map(|planning| planning.planning_id.clone())
                .ok_or_else(ApiError::planner_inactive)?;
            let reservation = crate::engine::mailbox::Reservation::planner(
                planner_run,
                &message,
                self.literal_slash.unwrap_or_default(),
                images.as_deref(),
                &id,
                self.streaming_behavior.unwrap_or_default(),
            )?
            .ok_or_else(ApiError::planner_inactive)?;
            let mut events = Vec::new();
            if inject_rework_note {
                events.push(EventKind::PlannerReworkNoteInjected);
            }
            events.push(EventKind::PlannerSteerSubmitted {
                receipt_in_metadata: true,
                planning_id: planning_id.clone(),
                request_id: id.clone(),
                instruction: instruction.trim().to_string(),
                images,
            });
            runtime.emit_outputs(events)?;
            if let Err(error) = reservation.send() {
                runtime.emit(EventKind::PlannerSteerStatus {
                    user_turn_offset: None,
                    planning_id,
                    request_id: id,
                    status: DeliveryStatus::Failed,
                    error: Some(error),
                })?;
            } else {
                receipts::watch(
                    service,
                    planner_run,
                    DeliveryTarget::Planner(planning_id),
                    id,
                );
            }
        }
        Ok(runtime.state.clone())
    }

    pub(super) fn message_node(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let Self {
            run_id,
            node,
            instruction,
            images,
            ..
        } = self;
        let mut runtime = service.runtime.lock()?;
        if run_id.as_deref() != Some(runtime.state.run_id.as_str()) {
            return Err(ApiError::conflict("Run changed while messaging node"));
        }
        runtime.message_completed_node(
            node.as_deref().unwrap_or_default(),
            instruction.as_deref().unwrap_or_default(),
            images,
        )?;
        Ok(runtime.state.clone())
    }

    // Decide queue-vs-live delivery under the same Run mutex as dispatch.
    // A stale browser may still send `intervene` after its queued turn started;
    // transparently steer that writer instead of rejecting or overwriting it.
    pub(super) fn intervene(mut self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let mut runtime = service.runtime.lock()?;
        // Preserve the existing selected-Run API when no identity was supplied,
        // but recheck an explicit identity atomically with queue acceptance.
        if self
            .run_id
            .as_deref()
            .is_some_and(|id| id != runtime.state.run_id)
        {
            return Err(ApiError::conflict("Run changed while messaging node"));
        }
        if self.request_id.as_deref().is_some_and(|id| {
            Uuid::parse_str(id)
                .map(|uuid| uuid.to_string() != id)
                .unwrap_or(true)
        }) {
            return Err("Invalid steer request ID".into());
        }
        // Replay passive acceptance or a live Steer before consulting the
        // node's new state: a lost response cannot dispatch the same turn twice.
        if node_steer_recorded(
            &runtime.state,
            self.request_id.as_deref(),
            self.node.as_deref(),
            self.execution_id.as_deref(),
            self.instruction.as_deref(),
            &self.images,
        )? {
            return Ok(runtime.state.clone());
        }
        let node = self.node.as_deref().unwrap_or_default();
        let instruction = self.instruction.as_deref().unwrap_or_default();
        if let Some(running) = runtime
            .state
            .executions
            .iter()
            .rev()
            .find(|execution| execution.node == node && execution.status == "running")
        {
            self.execution_id = Some(running.id.clone());
            drop(runtime);
            return self.steer_node(service);
        }
        if runtime.queue_waiting_node_message(
            node,
            instruction,
            self.images.clone(),
            self.request_id.clone(),
            self.literal_slash.unwrap_or_default(),
        )? {
            // No drive/unpause: this input belongs to the next normal
            // dispatch, including while a Planner revision holds the Run.
            return Ok(runtime.state.clone());
        }
        if service.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Wait for planning to finish"));
        }
        runtime.intervene_with_request_id(node, instruction, self.images, self.request_id, self.literal_slash.unwrap_or_default())?;
        let snapshot = runtime.state.clone();
        drop(runtime);
        drive(service.clone());
        Ok(snapshot)
    }

    pub(super) fn steer_node(self, service: &Arc<Service>) -> ApiResult<Snapshot> {
        let Self {
            run_id,
            node,
            instruction,
            images,
            request_id,
            execution_id,
            ..
        } = self;
        let node = node.ok_or("Select a node to steer")?;
        let instruction = instruction.ok_or("Enter a steering message")?;
        if !crate::model::has_message_content(&instruction, images.as_deref()) {
            return Err("Enter a steering message".into());
        }
        let execution_id = execution_id.ok_or("Missing execution identity")?;
        let request_id = request_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        if Uuid::parse_str(&request_id)
            .map(|id| id.to_string() != request_id)
            .unwrap_or(true)
        {
            return Err("Invalid steer request ID".into());
        }
        let images = images.filter(|items| !items.is_empty());
        let mut runtime = service.runtime.lock()?;
        if run_id.as_deref() != Some(runtime.state.run_id.as_str()) {
            return Err(ApiError::conflict("Run changed while steering"));
        }
        if node_steer_recorded(
            &runtime.state,
            Some(&request_id),
            Some(&node),
            Some(&execution_id),
            Some(&instruction),
            &images,
        )? {
            return Ok(runtime.state.clone());
        }
        {
            // Merger executions are steerable while their native process is
            // alive, exactly like node executions.
            let running = runtime
                .state
                .executions
                .iter()
                .chain(&runtime.state.mergers)
                .find(|e| e.id == execution_id && e.node == node && e.status == "running");
            if run_id.as_deref() != Some(runtime.state.run_id.as_str()) || running.is_none() {
                return Err(ApiError::conflict(
                    "Node execution is no longer running; send a new instruction instead",
                ));
            }
        }
        // Pin the exact live instance, persist acceptance, then enqueue while
        // still serialized with withdrawal. A failed transaction drops the lease.
        let reservation = crate::engine::mailbox::Reservation::node(
            &execution_id,
            instruction.trim(),
            self.literal_slash.unwrap_or_default(),
            images.as_deref(),
            &request_id,
            self.streaming_behavior.unwrap_or_default(),
        )?;
        runtime.emit(EventKind::Steered {
            execution_id: execution_id.clone(),
            node,
            instruction: instruction.trim().into(),
            request_id: Some(request_id.clone()),
            images,
        })?;
        if let Err(error) = reservation.send() {
            runtime.emit(EventKind::NodeSteerStatus {
                execution_id,
                request_id,
                status: DeliveryStatus::Failed,
                error: Some(error.clone()),
            })?;
            return Err(error.into());
        }
        receipts::watch(
            service,
            &runtime.state.run_id,
            DeliveryTarget::Execution(execution_id),
            request_id,
        );
        Ok(runtime.state.clone())
    }
}
