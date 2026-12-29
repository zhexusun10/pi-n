//! Admission waits for one predecessor, not for scheduler work. Release
//! can run during unwinding without the Run lock, so the predicate and
//! the wait both use the active-turn registry mutex.
use super::*;
use std::sync::MutexGuard;
use std::time::{Duration, Instant};

#[cfg(test)]
mod tests;

const ADMISSION_WAIT: Duration = Duration::from_millis(1500);

#[derive(Clone, Copy)]
enum Target<'a> {
    Opening { reserved: Option<&'a str> },
    Revision(&'a str),
}

enum Claim {
    Acquired(Lifecycle),
    Occupied(Arc<Condvar>),
}

impl Lifecycle {
    pub(in crate::server) fn acquire_revision(
        service: &Arc<Service>,
        run: &str,
    ) -> ApiResult<Self> {
        Target::Revision(run).acquire(service, ADMISSION_WAIT)
    }

    pub(in crate::server::planning_turn) fn acquire_opening(
        service: &Arc<Service>,
        reserved: Option<&str>,
    ) -> ApiResult<Self> {
        Target::Opening { reserved }.acquire(service, ADMISSION_WAIT)
    }

    /// Review selection and reservation share the caller's Run lock. Never
    /// park the driver behind the foreground turn whose work it must drain.
    pub(in crate::server::planning_turn) fn try_review_locked(
        service: &Arc<Service>,
        runtime: &MutexGuard<'_, Runtime>,
        run: &str,
    ) -> ApiResult<Option<Self>> {
        let mut active = active_turns().lock()?;
        match Target::Revision(run).claim(service, runtime, &mut active)? {
            Claim::Acquired(turn) => Ok(Some(turn)),
            Claim::Occupied(_) => Ok(None),
        }
    }
}

impl Target<'_> {
    fn check_driver(self, service: &Service) -> ApiResult<()> {
        if matches!(self, Self::Opening { .. }) && service.driving.load(Ordering::SeqCst) {
            return Err(ApiError::conflict(
                "Cannot open a new Run while its driver is active",
            ));
        }
        Ok(())
    }

    fn acquire(self, service: &Arc<Service>, budget: Duration) -> ApiResult<Lifecycle> {
        let deadline = Instant::now() + budget;
        loop {
            self.check_driver(service)?;
            // An occupied service can be busy in a long Runtime transaction.
            // Wait on its actual reservation without queuing for that mutex.
            if service.planning.load(Ordering::SeqCst) {
                let active = active_turns().lock()?;
                if let Some(released) = service_blocker(service, &active)? {
                    wait_for_release(active, released, deadline)?;
                    continue;
                }
            }
            let runtime = service.runtime.lock()?;
            let mut active = active_turns().lock()?;
            if Instant::now() >= deadline {
                return Err(busy());
            }
            match self.claim(service, &runtime, &mut active)? {
                Claim::Acquired(turn) => return Ok(turn),
                Claim::Occupied(released) => {
                    drop(runtime);
                    wait_for_release(active, released, deadline)?;
                }
            }
        }
    }

    /// The only reservation point, including automatic review. Revalidate
    /// routing under the Run lock before changing the busy bit or identity.
    fn claim(
        self,
        service: &Arc<Service>,
        runtime: &MutexGuard<'_, Runtime>,
        active: &mut ActiveTurns,
    ) -> ApiResult<Claim> {
        self.check_driver(service)?;
        let state = &runtime.state;
        if state.is_direct() {
            return Err(ApiError::conflict("Direct has no Planner conversation"));
        }
        let owner = match self {
            Self::Revision(run) if state.run_id != run => {
                return Err(ApiError::conflict("Run changed during graph revision"))
            }
            Self::Opening {
                reserved: Some(run),
            } if state.run_id != run || !state.events.is_empty() => {
                return Err(ApiError::new(
                    ErrorCode::SessionInUse,
                    "Workbench session already has a Run",
                ));
            }
            Self::Opening { reserved: None }
                if state.run_id.is_empty() || !state.events.is_empty() =>
            {
                Uuid::new_v4().to_string()
            }
            _ => state.run_id.clone(),
        };
        if let Some(released) = service_blocker(service, active)? {
            return Ok(Claim::Occupied(released));
        }
        if let Some(turn) = active.get(&owner) {
            return Ok(Claim::Occupied(turn.released.clone()));
        }
        active.insert(
            owner.clone(),
            ActiveTurn {
                service: Arc::downgrade(service),
                released: Arc::default(),
                stop: None,
                published: None,
            },
        );
        service.planning.store(true, Ordering::SeqCst);
        runtime.changes.notify();
        Ok(Claim::Acquired(Lifecycle {
            service: service.clone(),
            owner,
            revision: matches!(self, Self::Revision(_)),
            changes: runtime.changes.clone(),
            review: None,
            pause_sequence: None,
            approval_attempted: false,
            released: false,
        }))
    }
}

fn service_blocker(service: &Service, active: &ActiveTurns) -> ApiResult<Option<Arc<Condvar>>> {
    if !service.planning.load(Ordering::SeqCst) {
        return Ok(None);
    }
    active
        .values()
        .find(|turn| turn.belongs_to(service))
        .map(|turn| Some(turn.released.clone()))
        .ok_or_else(busy)
}

fn busy() -> ApiError {
    ApiError::conflict("Planner admission timed out waiting for the previous turn")
}

fn wait_for_release(
    active: MutexGuard<'_, ActiveTurns>,
    released: Arc<Condvar>,
    deadline: Instant,
) -> ApiResult<()> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or_else(busy)?;
    let (_active, timeout) = released.wait_timeout(active, remaining)?;
    if timeout.timed_out() {
        return Err(busy());
    }
    // A wake is not a grant. Drop the registry before reacquiring Runtime.
    Ok(())
}
