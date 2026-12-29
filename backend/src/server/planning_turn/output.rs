//! Persist the original bytes before acknowledging input. A failed log
//! cannot supply trustworthy byte cursors, but Pi and its tools must drain.
use super::*;
use serde_json::Value;

// PlanningStarted can register a writer before the first callback or Pi
// launch. Retire it on every exit, including an unwinding stream callback.
pub(super) struct PlanningWriter<'a> {
    owner: &'a str,
    planning_id: String,
    root: Option<PathBuf>,
}

impl<'a> PlanningWriter<'a> {
    pub(super) fn new(lifecycle: &'a Lifecycle, turn: &Turn) -> Self {
        Self {
            owner: &lifecycle.owner,
            planning_id: turn.running.planning_id.clone(),
            root: None,
        }
    }

    pub(super) fn track(&mut self, root: &std::path::Path) {
        self.root = Some(root.to_owned());
    }
}

impl Drop for PlanningWriter<'_> {
    fn drop(&mut self) {
        crate::file_changes::settle_planning(self.owner, &self.planning_id);
        if let Some(root) = &self.root {
            let _ = crate::file_changes::persist_run(root, self.owner);
        }
    }
}

pub(super) struct PlannerOutput {
    planning_id: String,
    repository: String,
    log: fs::File,
    next_offset: u64,
    error: Option<std::io::Error>,
    boundary: crate::transcript::RecordBoundary,
}

impl PlannerOutput {
    pub(super) fn open(turn: &Turn) -> ApiResult<Self> {
        let log =
            fs::File::create(turn.directory.join("planner.jsonl")).map_err(ApiError::internal)?;
        crate::file_changes::reset_planning(
            turn.running.run_id.as_deref().unwrap_or_default(),
            &turn.running.planning_id,
        );
        Ok(Self {
            planning_id: turn.running.planning_id.clone(),
            repository: turn.input.request.config.repository.clone(),
            log,
            next_offset: 0,
            error: None,
            boundary: Default::default(),
        })
    }

    pub(super) fn capture(
        &mut self,
        lifecycle: &Lifecycle,
        text: &str,
        mut observe: impl FnMut(&Value),
    ) {
        let owner = &lifecycle.owner;
        // A partial write invalidates subsequent byte positions, not a
        // later, fully written consumption receipt. Keep draining the log.
        let mut offset = self.error.is_none().then_some(self.next_offset);
        let written = match self.log.write_all(text.as_bytes()) {
            Ok(()) => {
                self.next_offset += text.len() as u64;
                true
            }
            Err(error) => {
                self.error.get_or_insert(error);
                false
            }
        };
        // Engine chunks contain complete rows. Count the original bytes,
        // including diagnostics, UTF-8 and CRLF, not the decoded JSON.
        for row in text.split_inclusive('\n') {
            if !self.boundary.accepts(row) {
                break;
            }
            if let Some(event) = parse_event(row) {
                if written {
                    observe_planner_steer_value(
                        &lifecycle.service,
                        owner,
                        &self.planning_id,
                        &event,
                        offset,
                    );
                }
                observe(&event);
            }
            offset = offset.map(|start| start + row.len() as u64);
        }
        if written {
            notify_planning_output(owner, &self.planning_id);
        }
        if text.contains("\"tool") || text.contains("\"pi_n_process") {
            crate::file_changes::update_planning_from_log_chunk(
                owner,
                &self.planning_id,
                &self.repository,
                &self.repository,
                text,
            );
        }
    }

    pub(super) fn finish(self) -> ApiResult<()> {
        if let Some(error) = self.error {
            return Err(ExecutionFailure::new(
                FailureKind::Persistence,
                format!("Cannot persist planning output: {error}"),
            )
            .into());
        }
        Ok(())
    }
}

fn parse_event(row: &str) -> Option<Value> {
    let row = row.trim();
    // Untimed assistant deltas cannot affect tools, delivery or counters.
    if !row.starts_with('{')
        || (row.contains("\"assistantMessageEvent\":{")
            && !row.contains("\"timestamp\"")
            && !row.contains("\"piNReceivedAt\""))
    {
        return None;
    }
    serde_json::from_str(row).ok()
}

#[cfg(all(test, feature = "fixture"))]
#[test]
fn log_failure_drains_tools_but_never_invents_a_consumption_cursor() {
    use super::tests::{config, start};
    use crate::server::service_responsiveness_tests::primary;

    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let (owner, turn) = start(&service, &config(temp.path()));
    let id = Uuid::new_v4().to_string();
    let planning_id = &turn.running.planning_id;
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: planning_id.clone(),
            request_id: id.clone(),
            instruction: "follow up".into(),
            images: None,
        })
        .unwrap();
    let receipt = serde_json::json!({"type":"message_start","piNRequestId":id,
        "message":{"role":"user","piNPlannerSteerId":id,"content":"follow up"}});
    let mut output = PlannerOutput::open(&turn).unwrap();
    let reader = fs::File::open(turn.directory.join("planner.jsonl")).unwrap();
    let writer = std::mem::replace(&mut output.log, reader);
    let mut drained = false;
    let lost = format!("{receipt}\n{{\"type\":\"tool_execution_end\"}}\n");
    output.capture(&owner, &lost, |row| {
        drained |= row["type"] == "tool_execution_end"
    });
    assert!(drained);
    let key = DeliveryTarget::Planner(planning_id.as_str()).request(&id);
    assert_ne!(
        key.status(&service.runtime.lock().unwrap().state),
        Some(DeliveryStatus::Consumed)
    );

    output.log = writer;
    output.capture(&owner, &format!("{receipt}\n"), |_| {});
    assert_eq!(output.finish().unwrap_err().code, ErrorCode::InternalError);
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(key.status(&runtime.state), Some(DeliveryStatus::Consumed));
    assert!(!runtime.state.events.iter().any(|event| matches!(
        event.kind,
        EventKind::PlannerSteerStatus {
            user_turn_offset: Some(_),
            ..
        }
    )));
}
