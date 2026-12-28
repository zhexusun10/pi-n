//! Resolve the click once, under the Run lock. A committed request fences
//! scheduling; it says nothing about signal delivery, drain or Run outcome.
use super::*;
use crate::process_control::{self as process, MergerStop};

enum Target<'a> {
    Run,
    Planner(&'a str),
    Node { name: &'a str, id: &'a str },
    Merger { name: &'a str, id: &'a str },
    Direct(&'a str),
    Startup { index: usize, seen: i64 },
}

impl<'a> Target<'a> {
    fn decode(request: &'a ControlRequest) -> ApiResult<(&'a str, Self)> {
        use ControlAction::*;
        let run = request.run_id.as_deref().filter(|id| !id.trim().is_empty())
            .ok_or_else(|| ApiError::invalid("Missing Run identity"))?;
        let invalid = || ApiError::invalid("Missing or inconsistent Stop target");
        let node = request.node.as_deref();
        let execution = request.execution_id.as_deref();
        let planner = request.planning_id.as_deref();
        // Graph IDs are literal, including all-space IDs.
        if node == Some("") || execution.or(planner).is_some_and(|id| id.trim().is_empty())
            || request.draft_sequence.is_some() || request.recovery_sequence.is_some()
        {
            return Err(invalid());
        }
        let target = match (request.action, node, execution, planner,
            request.direct_start_index, request.direct_start_sequence)
        {
            (Stop | Cancel, None, None, None, None, None) => Self::Run,
            (StopPlanner, None, None, Some(id), None, None) => Self::Planner(id),
            (StopMerger, Some(name), Some(id), None, None, None) => Self::Merger { name, id },
            (Stop, Some(name), Some(id), None, None, None) => Self::Node { name, id },
            (Stop, None, Some(id), None, None, None) => Self::Direct(id),
            (Stop, None, None, None, Some(index), Some(seen)) => Self::Startup { index, seen },
            _ => return Err(invalid()),
        };
        Ok((run, target))
    }

    fn decide(self, state: &Snapshot, serial: bool, published: Option<&str>) -> ApiResult<Decision> {
        let stale = || ApiError::conflict("Stop target changed; reload this conversation");
        match self {
            Self::Planner(id) => {
                // A revision may be published before its first summary. It
                // can also have committed while its lifecycle is retiring.
                if serial || published != Some(id) || state.planning_turns.get(id)
                    .is_some_and(|summary| summary.status.as_deref() != Some("running"))
                {
                    return Err(stale());
                }
                Ok(Decision::Planner(Uuid::parse_str(id).map_err(|_| stale())?))
            }
            Self::Run => {
                if serial || state.stop_requested || matches!(state.phase,
                    RunPhase::Empty | RunPhase::Rejected | RunPhase::Completed | RunPhase::LaunchingResult)
                {
                    return Err(stale());
                }
                let mut plan = Batch::pause(state);
                plan.whole_run = true;
                plan.workers(state, None);
                plan.mergers.extend(state.mergers.iter()
                    .filter(|e| e.status == "running").map(|e| e.id.clone()));
                Ok(Decision::Commit(plan))
            }
            Self::Node { name, id } | Self::Merger { name, id } => {
                let merger = matches!(self, Self::Merger { .. });
                if steering::current_writer(state, name, id)? != merger {
                    return Err(stale());
                }
                let mut plan = Batch::default();
                if merger {
                    plan.mergers.push(id.into());
                } else {
                    plan.workers.push((name.into(), id.into()));
                }
                Ok(Decision::Commit(plan))
            }
            Self::Direct(id) if serial => {
                if state.latest_attempt("task").is_some_and(|e| e.id == id && e.status == "completed")
                    && state.nodes.get("task").is_some_and(|n| n.status == "completed")
                {
                    return Ok(Decision::Unchanged);
                }
                if steering::current_writer(state, "task", id)? {
                    return Err(stale());
                }
                let mut plan = Batch::pause(state);
                plan.workers.push(("task".into(), id.into()));
                Ok(Decision::Commit(plan))
            }
            Self::Startup { index, seen } if serial => {
                // Both coordinates must describe the same pre-Started view.
                // A cursor from another Run or after Started is not a slot.
                if !RunDecision::DirectDispatch.is_current(state, seen)
                    || (seen != 0 && !state.observed(&state.run_id, seen))
                    || state.events.iter().take_while(|e| e.sequence <= seen)
                        .filter(|e| matches!(e.kind, EventKind::Started { .. })).count() != index
                {
                    return Err(stale());
                }
                if let Some(attempt) = state.executions.get(index) {
                    return Target::Direct(&attempt.id).decide(state, serial, published);
                }
                if index != state.executions.len() {
                    return Err(stale());
                }
                if index == 0 && state.phase == RunPhase::Planning && !state.approved {
                    // Preserve the opening message and attachments. Approval
                    // will pause before the first dispatch; no Planner to kill.
                    if state.stop_requested {
                        return Ok(Decision::Unchanged);
                    }
                    return Ok(Decision::Commit(Batch {
                        events: vec![EventKind::StopRequested],
                        ..Default::default()
                    }));
                }
                match state.nodes.get("task").map(|node| node.status.as_str()) {
                    Some("completed") => Ok(Decision::Unchanged),
                    Some("waiting" | "dirty") if state.approved && !state.paused => {
                        Ok(Decision::Commit(Batch::pause(state)))
                    }
                    _ => Err(stale()),
                }
            }
            _ => Err(ApiError::invalid("Direct Stop requires a Direct Run")),
        }
    }
}

enum Decision {
    Unchanged,
    Planner(Uuid),
    Commit(Batch),
}

#[derive(Default)]
struct Batch {
    events: Vec<EventKind>,
    workers: Vec<(String, String)>,
    mergers: Vec<String>,
    whole_run: bool,
}

impl Batch {
    fn pause(state: &Snapshot) -> Self {
        let mut plan = Self::default();
        // Publication can own the phase even when Pause is unavailable.
        if state.pause_blocker(true).is_none() {
            plan.events.push(EventKind::Paused { paused: true });
        }
        plan.events.push(EventKind::StopRequested);
        plan
    }

    fn workers(&mut self, state: &Snapshot, node: Option<&str>) {
        self.workers.extend(state.executions.iter()
            .filter(|e| e.status == "running" && node.is_none_or(|name| name == e.node))
            .map(|e| (e.node.clone(), e.id.clone())));
    }

    fn apply(mut self, command: RunCommand<'_>, runtime: MutexGuard<'_, Runtime>) -> ApiResult<CapturedSnapshot> {
        let state = &runtime.state;
        let mut mergers = Vec::new();
        for id in &self.mergers {
            // Validate before COMMIT, but don't cancel. An inline operation
            // may retire while its terminal event waits for the Run lock.
            let run = &state.run_id;
            match MergerStop::capture(id).map_err(ApiError::internal)? {
                Some(stop) if stop.owner == format!("{run}:merger:{id}")
                    || stop.owner == process::publication_owner(run)
                    || state.executions.iter().any(|e| e.status == "running"
                        && stop.owner == process::execution_owner(run, &e.node, &e.id)) =>
                {
                    mergers.push(stop);
                }
                Some(_) => return Err(ApiError::conflict("Foreign Merger reservation")),
                None if self.whole_run => (),
                None => return Err(ApiError::conflict("Merger execution is no longer active")),
            }
        }
        let execution_ids: Vec<_> = self.workers.iter().map(|(_, id)| id)
            .chain(&self.mergers)
            .filter(|id| !state.execution_stop_requests.contains(id))
            .cloned().collect();
        if !execution_ids.is_empty() {
            self.events.push(EventKind::ExecutionStopRequested { execution_ids });
        }
        let signals = Signals {
            workers: self.workers,
            mergers,
            whole_run: self.whole_run,
            publication: self.whole_run && state.phase.publishing(),
        };
        command.publish(runtime, self.events, AfterCommit::Stop(signals))
    }
}

impl RunCommand<'_> {
    pub(super) fn stop(mut self, request: ControlRequest) -> ApiResult<CapturedSnapshot> {
        let (run, target) = Target::decode(&request)?;
        let runtime = self.acquire(Some(run), |_| Ok(()))?;
        let published = if matches!(target, Target::Planner(_)) {
            active_planning_id(&runtime)?
        } else {
            None
        };
        match target.decide(&runtime.state, runtime.is_serial(), published.as_deref())? {
            Decision::Unchanged => Ok(runtime.capture_snapshot()),
            Decision::Planner(id) => {
                // Only the Planner lifecycle can commit its own terminal.
                // Lost replies in this window recover as unknown, not success.
                self.planner_stop_intent(&runtime, id)?;
                cancel_planning(self.service, &runtime, StopScope::Planner)?;
                Ok(runtime.capture_snapshot())
            }
            Decision::Commit(plan) => plan.apply(self, runtime),
        }
    }

    // Topology Pause shares worker capture, never Planner or independent Merger Stop.
    pub(super) fn stop_workers(
        self,
        runtime: MutexGuard<'_, Runtime>,
        events: Vec<EventKind>,
        node: Option<&str>,
        whole_run: bool,
    ) -> ApiResult<CapturedSnapshot> {
        let mut plan = Batch { events, whole_run, ..Default::default() };
        plan.workers(&runtime.state, node);
        plan.apply(self, runtime)
    }
}

pub(super) struct Signals {
    workers: Vec<(String, String)>,
    mergers: Vec<MergerStop>,
    whole_run: bool,
    publication: bool,
}

#[cfg(test)]
thread_local! {
    pub(super) static INTERRUPT_BEFORE_SIGNALS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Signals {
    pub(super) fn send(self, service: &Service, runtime: &MutexGuard<'_, Runtime>) {
        let run = runtime.state.run_id.as_str();
        #[cfg(test)]
        if INTERRUPT_BEFORE_SIGNALS.replace(false) {
            return;
        }
        let report = |target: &str, result: Result<(), String>| {
            if let Err(error) = result {
                eprintln!("Stop committed for {run}/{target}; signal unconfirmed: {error}");
            }
        };
        if self.whole_run {
            report("planner", cancel_planning(service, runtime, StopScope::Run).map_err(Into::into));
        }
        for (node, id) in self.workers {
            report(&id, process::stop_attempt(&process::execution_owner(run, &node, &id)));
        }
        for merger in self.mergers {
            report(&merger.id, merger.signal());
        }
        if self.publication {
            report("publication", process::signal_exact(&process::publication_owner(run)));
        }
    }
}
