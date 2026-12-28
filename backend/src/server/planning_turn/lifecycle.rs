//! Own the planning slot, cancellation boundary and scheduling-only pauses.
//! When both locks are needed, always take Runtime before the turn registry.
use crate::model::RunPhase;
use super::*;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::server) enum StopScope {
    Planner,
    Run,
}

// Register the actual owner. A new Run can be admitted before the service's
// previous selection is replaced, so the busy bit alone cannot identify it.
#[derive(Default)]
struct ActiveTurn {
    stop: Option<StopScope>,
    // Only discover a turn after publication. The same lifecycle that owns
    // cancellation also retires this hint on completion, failure or unwind.
    published: Option<(PathBuf, String)>,
}
type ActiveTurns = HashMap<String, ActiveTurn>;
fn active_turns() -> &'static Mutex<ActiveTurns> {
    static ACTIVE: OnceLock<Mutex<ActiveTurns>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

pub(in crate::server) fn active_planning_ids(root: &std::path::Path) -> ApiResult<Vec<(String, String)>> {
    Ok(active_turns().lock()?.iter().filter_map(|(run, turn)| {
        let (directory, planning) = turn.published.as_ref()?;
        (directory == root).then(|| (run.clone(), planning.clone()))
    }).collect())
}

pub(in crate::server) fn active_planning_id(runtime: &Runtime) -> ApiResult<Option<String>> {
    let turns = active_turns().lock()?;
    Ok(turns.get(&runtime.state.run_id)
        .and_then(|turn| turn.published.as_ref())
        .filter(|(root, _)| root == &runtime.root)
        .map(|(_, id)| id.clone()))
}

/// Called under the Run lock so a late Stop cannot land on the next turn.
pub(in crate::server) fn cancel_planning(
    service: &Service,
    runtime: &std::sync::MutexGuard<'_, Runtime>,
    scope: StopScope,
) -> ApiResult<()> {
    if !service.planning.load(Ordering::SeqCst) {
        return Ok(());
    }
    let run_id = &runtime.state.run_id;
    let mut active = active_turns().lock()?;
    if let Some(turn) = active.get_mut(run_id) {
        let status = &mut turn.stop;
        // A conversation Stop cannot downgrade an existing Run-wide Stop.
        if *status != Some(StopScope::Run) {
            *status = Some(scope);
        }
        // Planner-only Stop has no Run event to wake a draining revision.
        runtime.revision_barrier.notify();
        // Mark the process owner even for Run-wide Stop. A process may still
        // be between the pre-launch check and native process registration.
        // The lifecycle already owns cancellation (including the launch
        // fence). A failed native signal does not undo that acceptance.
        if let Err(error) = crate::engine::stop_planning(run_id) {
            eprintln!("Planner cancellation recorded for {run_id}; signal unconfirmed: {error}");
        }
    }
    Ok(())
}

pub(in crate::server) fn check_planning_cancelled(run_id: &str) -> Result<(), String> {
    let active = active_turns().lock().map_err(|e| e.to_string())?;
    if active.get(run_id).is_some_and(|turn| turn.stop.is_some()) {
        return Err("Planning was stopped for this Run".into());
    }
    Ok(())
}

#[cfg(all(test, feature = "fixture"))]
pub(in crate::server) fn planner_conversation_stopped(run_id: &str) -> ApiResult<bool> {
    Ok(active_turns().lock()?.get(run_id).and_then(|turn| turn.stop) == Some(StopScope::Planner))
}

pub(in crate::server) struct Lifecycle {
    pub(super) service: Arc<Service>,
    pub(super) owner: String,
    revision: bool,
    pub(super) review: Option<ReviewTarget>,
    pause_sequence: Option<i64>,
    released: bool,
}

impl Lifecycle {
    pub(in crate::server) fn acquire(service: &Arc<Service>, revision: bool) -> ApiResult<Self> {
        // Allow an interrupted predecessor up to 1.5 s to finish.
        for _ in 0..30 {
            if !revision && service.driving.load(Ordering::SeqCst) {
                break;
            }
            if !service.planning.load(Ordering::SeqCst) {
                let runtime = service.runtime.lock()?;
                if let Some(turn) = Self::try_acquire_locked(service, &runtime, revision)? {
                    return Ok(turn);
                }
            }
            thread::sleep(std::time::Duration::from_millis(50));
        }
        Err(ApiError::conflict("Another operation is running"))
    }

    pub(super) fn try_acquire_locked(
        service: &Arc<Service>,
        runtime: &Runtime,
        revision: bool,
    ) -> ApiResult<Option<Self>> {
        if service.planning.load(Ordering::SeqCst)
            || (!revision && service.driving.load(Ordering::SeqCst))
        {
            return Ok(None);
        }
        let state = &runtime.state;
        let owner = if !revision && (state.run_id.is_empty() || !state.events.is_empty()) {
            Uuid::new_v4().to_string()
        } else {
            state.run_id.clone()
        };
        let mut active = active_turns().lock()?;
        if active.contains_key(&owner) {
            return Ok(None);
        }
        active.insert(owner.clone(), ActiveTurn::default());
        service.planning.store(true, Ordering::SeqCst);
        Ok(Some(Self {
            service: service.clone(),
            owner,
            revision,
            review: None,
            pause_sequence: None,
            released: false,
        }))
    }

    pub(in crate::server) fn publish_identity(&self, root: &std::path::Path, planning_id: &str) {
        let mut active = active_turns().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(turn) = active.get_mut(&self.owner) {
            turn.published = Some((root.to_path_buf(), planning_id.to_owned()));
        }
    }

    pub fn check_cancelled(&self) -> ApiResult<()> {
        check_planning_cancelled(&self.owner).map_err(ApiError::conflict)
    }

    pub(super) fn stop_requested(&self) -> bool {
        active_turns()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&self.owner)
            .is_some_and(|turn| turn.stop.is_some())
    }

    pub fn pause_for_revision(&mut self, runtime: &mut Runtime) -> ApiResult<()> {
        if !runtime.state.paused {
            runtime.pause(true)?;
            self.pause_sequence = runtime.state.events.last().map(|event| event.sequence);
        }
        Ok(())
    }

    pub(super) fn retain_revision_pause(&mut self) {
        self.pause_sequence = None;
    }

    fn resume_if_owned(&self, runtime: &mut Runtime) {
        let Some(sequence) = self.pause_sequence else {
            return;
        };
        let state = &runtime.state;
        if !state.approved || !state.paused || state.phase != RunPhase::Paused || state.stop_requested {
            return;
        }
        // A later Pause belongs to the user even when the graph was already
        // paused. Never turn that Pause into an implicit Continue.
        if RunDecision::Scheduling.is_current(state, sequence) {
            if let Err(error) = runtime.resume_scheduling() {
                eprintln!("Cannot resume scheduling after Planner revision: {error}");
            }
        }
    }

    fn release(&mut self) -> Option<StopScope> {
        if self.released {
            return None;
        }
        let mut active = active_turns()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let stop = active.remove(&self.owner).and_then(|turn| turn.stop);
        crate::process_control::clear_owner_stop(&crate::process_control::planning_owner(
            &self.owner,
        ));
        self.service.planning.store(false, Ordering::SeqCst);
        self.released = true;
        drop(active);
        // Even an unscheduled finish or unwinding reservation releases
        // the hold that can be the driver's only remaining wait condition.
        planner_released(&self.service);
        stop
    }

    pub fn finish(mut self, mut result: TurnResult) -> TurnResult {
        let service = self.service.clone();
        let (stop, scheduled) = {
            let mut runtime = service
                .runtime
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            // Keep Runtime locked until the pause and busy flag agree. A
            // waiting driver can only collect work after observing both.
            let stop = self.release();
            let same_run = runtime.state.run_id == self.owner;
            // A failed background launch must neither pause a delivered Run
            // nor cause a later user message to retry the same launch.
            if let (Some(target), None, Err(TurnFailure::Rejected(_))) = (&self.review, stop, &result) {
                if target.is_current(&runtime.state) {
                    if let Err(save) = runtime.emit(EventKind::SharedWorkspaceReviewRequested {
                        execution_id: target.execution.clone(),
                    }) {
                        eprintln!("Cannot record review request for {}: {save}", self.owner);
                    }
                }
            }
            if same_run && stop != Some(StopScope::Run) {
                self.resume_if_owned(&mut runtime);
                if self.pause_sequence.is_some() && result.is_ok() {
                    result = Ok(runtime.capture_snapshot());
                }
            }
            let schedule = same_run
                && stop != Some(StopScope::Run)
                && (self.revision || result.is_ok())
                && runtime.state.approved
                && runtime.state.scheduling_in_progress()
                && !runtime.state.stop_requested
                && !runtime.state.paused;
            if schedule {
                // Reserve the driver before a concurrent reload can interpret
                // this newly runnable Run as an interrupted process.
                RunLifecycle::Schedule.finalize(&service, runtime, &self.owner);
            } else {
                // Seal before the next Planner can replace the provisional
                // evidence. A draft awaiting approval is not terminal.
                RunLifecycle::Settle.finalize(&service, runtime, &self.owner);
            }
            (stop, schedule)
        };
        // A settings save during post-commit cleanup deferred to the Planner.
        // Recheck the exact draft only after releasing the planning slot.
        if stop.is_none() && !scheduled {
            if let Ok(snapshot) = &mut result {
                match reconcile_approval(&service, snapshot) {
                    Ok(Some(approved)) => *snapshot = approved,
                    Ok(None) => {}
                    Err(error) => eprintln!("Cannot auto-approve committed Planner draft: {error}"),
                }
            }
        }
        result
    }
}

impl Drop for Lifecycle {
    fn drop(&mut self) {
        // Covers panic unwinding as well as admission and preparation errors.
        self.release();
    }
}

pub(super) fn approve_committed(
    runtime: &mut Runtime,
    mode: &str,
    auto_approve: bool,
) -> ApiResult<()> {
    if mode == "serial"
        || (auto_approve && !runtime.state.approved && !runtime.state.graph.nodes.is_empty())
    {
        runtime.approve()?;
    }
    Ok(())
}

/// Capture the draft identity before dropping Runtime to wait for the source lock.
/// Automatic and manual approval stay bound to the same proposal while waiting.
#[derive(PartialEq, Eq)]
pub(in crate::server) struct PendingDraft {
    run_id: String,
    repository: PathBuf,
    planning_id: Option<String>,
    approval_sequence: i64,
    pub(in crate::server) approvable: bool,
}

enum Approval {
    Manual,
    Saved,
}

impl PendingDraft {
    pub(in crate::server) fn capture(state: &Snapshot) -> Option<Self> {
        let view = state.run_projection();
        if !view.capabilities.reject.allowed {
            return None;
        }
        Some(Self {
            run_id: state.run_id.clone(),
            repository: PathBuf::from(&state.config.as_ref()?.repository),
            planning_id: state.planning_id.clone(),
            approval_sequence: view.approval_sequence?,
            approvable: view.capabilities.approve.allowed,
        })
    }

    // Unlike recovery and edit cursors, approvalSequence names the proposal
    // itself. Renaming preserves it; the rename's sequence cannot replace it.
    pub(in crate::server) fn reviewed(state: &Snapshot, seen: i64) -> ApiResult<Self> {
        let draft = Self::capture(state)
            .ok_or_else(|| ApiError::conflict("This plan is no longer awaiting approval"))?;
        if seen != draft.approval_sequence {
            return Err(ApiError::conflict(
                "The plan changed; reload and review the current draft",
            ));
        }
        Ok(draft)
    }

    pub(in crate::server) fn approve_manually(
        self,
        service: &Arc<Service>,
        commit: impl FnOnce(&mut Runtime) -> ApiResult<()>,
    ) -> ApiResult<CapturedSnapshot> {
        self.approve(service, Approval::Manual, commit)?.ok_or_else(|| {
            ApiError::conflict("Run changed; reload this conversation before controlling it")
        })
    }

    pub(in crate::server) fn approve_if_enabled(
        self,
        service: &Arc<Service>,
    ) -> ApiResult<Option<CapturedSnapshot>> {
        self.approve(service, Approval::Saved, |runtime| Ok(runtime.approve()?))
    }

    fn approve(
        self, service: &Arc<Service>, approval: Approval,
        commit: impl FnOnce(&mut Runtime) -> ApiResult<()>,
    ) -> ApiResult<Option<CapturedSnapshot>> {
        let source = source_lock(&self.repository)?;
        let _source = source.lock()?;
        let mut runtime = service.runtime.lock()?;
        let state = &runtime.state;
        if !self.approvable || Self::capture(state).as_ref() != Some(&self) {
            return Ok(None);
        }
        let planning = service.planning.load(Ordering::SeqCst);
        let _activity = match approval {
            Approval::Saved => {
                if planning
                    || state.stop_requested
                    || state.plan_type.as_deref() != Some("graph")
                    || saved_auto_approve(&runtime) != Some(true)
                {
                    return Ok(None);
                }
                None
            }
            Approval::Manual => {
                if planning {
                    return Err(ApiError::conflict("Wait for planning to finish"));
                }
                Some(ActivityGuard::begin(
                    &self.run_id,
                    "approve",
                    "source_capture",
                    "",
                ))
            }
        };
        crate::workspace::validate_binding(&self.repository)?;
        commit(&mut runtime)?;
        let snapshot = runtime.capture_snapshot();
        drive_locked(service, runtime);
        Ok(Some(snapshot))
    }
}

fn reconcile_approval(service: &Arc<Service>, state: &Snapshot) -> ApiResult<Option<CapturedSnapshot>> {
    match PendingDraft::capture(state) {
        Some(draft) if draft.planning_id.is_some() => draft.approve_if_enabled(service),
        _ => Ok(None),
    }
}
