//! Count busy turns, not tool events. A turn can only release its own
//! contribution, including on abort or teardown without a final event.
use crate::{path_identity, process_control};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Condvar, LazyLock, Mutex},
    time::{Duration, Instant},
};

// Repository -> Run (None for anonymous turns) -> number of busy turns.
type Writers = HashMap<String, HashMap<Option<String>, usize>>;
static ACTIVE: LazyLock<Mutex<Writers>> = LazyLock::new(Mutex::default);
static CHANGED: Condvar = Condvar::new();

pub(crate) struct SourceWriter {
    repo: String,
    run: Option<String>,
    active: bool,
}

impl SourceWriter {
    pub(crate) fn new(repository: &Path, run: Option<&str>) -> Self {
        Self {
            repo: path_identity::path_key(repository),
            run: run.filter(|id| !id.is_empty()).map(str::to_owned),
            active: false,
        }
    }

    pub(crate) fn set_active(&mut self, active: bool) {
        if self.active == active {
            return;
        }
        let mut writers = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if active {
            let owners = writers.entry(self.repo.clone()).or_default();
            *owners.entry(self.run.clone()).or_default() += 1;
        } else if let Some(owners) = writers.get_mut(&self.repo) {
            if let Some(count) = owners.get_mut(&self.run) {
                *count -= 1;
                if *count == 0 {
                    owners.remove(&self.run);
                    if owners.is_empty() {
                        writers.remove(&self.repo);
                    }
                    CHANGED.notify_all();
                }
            }
        }
        self.active = active;
    }
}

impl Drop for SourceWriter {
    fn drop(&mut self) {
        self.set_active(false);
    }
}

/// Anonymous turns are never exempt, even for a reader without a Run.
pub(crate) fn wait_for_source_writers_idle(
    repository: &Path,
    max_wait: Duration,
) -> Result<bool, String> {
    if max_wait.is_zero() {
        process_control::check_current_owner_stop()?;
        return Ok(false);
    }
    let repo = path_identity::path_key(repository);
    let run = process_control::current_run_id();
    let deadline = Instant::now() + max_wait;
    let mut writers = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    while writers
        .get(&repo)
        .is_some_and(|owners| owners.keys().any(|owner| owner.is_none() || owner != &run))
    {
        process_control::check_current_owner_stop()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(false);
        }
        let slice = remaining.min(Duration::from_millis(50));
        writers = CHANGED
            .wait_timeout(writers, slice)
            .unwrap_or_else(|e| e.into_inner())
            .0;
    }
    Ok(true)
}

/// Wait for active source writers using a shared remaining `budget`, deducting
/// the elapsed wait time so retries cannot multiply the maximum stall.
pub(crate) fn wait_for_source_writers_with_budget(
    repository: &Path,
    budget: &mut Duration,
) -> Result<bool, String> {
    if budget.is_zero() {
        process_control::check_current_owner_stop()?;
        return Ok(false);
    }
    let started = Instant::now();
    let idle = wait_for_source_writers_idle(repository, *budget)?;
    *budget = budget.saturating_sub(started.elapsed());
    Ok(idle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_turns_cannot_clear_each_other_or_exempt_anonymous_writes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let idle = || wait_for_source_writers_idle(repo, Duration::from_millis(2)).unwrap();
        for run in [Some("same"), None] {
            let mut first = SourceWriter::new(repo, run);
            let mut second = SourceWriter::new(repo, run);
            first.set_active(true);
            second.set_active(true);
            second.set_active(true);
            drop(first);
            assert!(!idle());
            assert_eq!(
                process_control::with_owner("same:node:n", idle),
                run.is_some()
            );
            second.set_active(false);
            assert!(idle());
        }
    }
}
