//! Clear or retire Runs with their cleanup claims and invalidate affected projections.
use super::*;
use crate::model::RunPhase;

impl Runtime {
    /// Safe without another Run's runtime mutex: deleted IDs cannot be reused,
    /// and stale writers are rejected by the store's deletion tombstones.
    pub fn retry_deleted_cleanups(&self) -> Result<(), String> {
        for task in self.store.pending_cleanups()? {
            if task.manifest.sequence.is_none() {
                if let Err(error) = crate::cleanup::attempt(&self.root, &self.store, &task) {
                    eprintln!("[Pi^n] Pending cleanup {}: {error}", task.run_id);
                }
            }
        }
        Ok(())
    }

    pub fn reset_workspace(&mut self) -> Result<Snapshot, String> {
        if self.active() {
            return Err("Pause and wait for the current executions to finish first".into());
        }
        self.cleanup_worktrees()?;
        self.store.select_run(None)?;
        self.replace_state(Snapshot {
            mode: crate::model::CompileState {
                config: self.state.settings_seed(),
                ..Default::default()
            }.into(),
            ..Snapshot::default()
        })?;
        self.touch();
        Ok(self.state.clone())
    }

    pub(crate) fn is_run_active(state: &Snapshot) -> bool {
        let facts = state.activity_facts();
        matches!(state.phase, RunPhase::Planning | RunPhase::LaunchingResult)
            || facts.owns_workspace()
            || facts.execution_running
            || facts.planner_running
    }

    pub fn clear_history(&mut self) -> Result<(), String> {
        self.clear_history_deferred()?;
        self.store.reclaim_deleted_pages();
        if let Err(error) = self.retry_deleted_cleanups() {
            eprintln!("[Pi^n] History cleared; filesystem cleanup remains queued: {error}");
        }
        Ok(())
    }

    /// Online callers commit deletion under the Run locks, then let the
    /// maintenance worker remove files without blocking API requests.
    pub(crate) fn clear_history_deferred(&mut self) -> Result<(), String> {
        if self.active() {
            return Err("Pause and wait for the current executions to finish first".into());
        }
        let mut cleanups = Vec::new();
        for run_id in self.store.runs()? {
            let stored;
            let state = if run_id == self.state.run_id {
                &self.state
            } else {
                stored = self.store.load(&run_id)?;
                &stored
            };
            if Self::is_run_active(state) {
                return Err("Cannot clear history while another Run is active; reopen interrupted Runs first".into());
            }
            cleanups.push((
                run_id,
                crate::cleanup::manifest(&self.root, &self.store, state, true)?,
            ));
        }
        // Validate every directory first, then atomically transfer ownership to
        // the cleanup queue with deletion. Filesystem failure cannot orphan it.
        self.store.clear_with_cleanup_deferred(&cleanups)?;
        self.replace_state(Snapshot {
            mode: crate::model::CompileState {
                config: self.state.settings_seed(),
                ..Default::default()
            }.into(),
            ..Snapshot::default()
        })?;
        self.touch();
        Ok(())
    }

    pub fn delete_run(&mut self, run_id: &str) -> Result<(), String> {
        self.delete_runs(&[run_id.to_owned()])
    }

    pub fn delete_runs(&mut self, run_ids: &[String]) -> Result<(), String> {
        self.delete_runs_deferred(run_ids)?;
        self.store.reclaim_deleted_pages();
        // Logical deletion has committed. Filesystem failures remain retryable
        // without making the browser retain a conversation that no longer exists.
        for run_id in run_ids {
            if let Err(error) = self.retry_cleanup(run_id) {
                eprintln!(
                    "[Pi^n] Run {run_id} deleted; filesystem cleanup remains queued: {error}"
                );
            }
        }
        Ok(())
    }

    /// Persist cleanup ownership atomically with deletion, but do no recursive
    /// filesystem cleanup while the server holds one or more Run locks.
    pub(crate) fn delete_runs_deferred(&mut self, run_ids: &[String]) -> Result<(), String> {
        let mut cleanups = Vec::new();
        for run_id in run_ids {
            let stored;
            let target = if self.state.run_id == *run_id {
                &self.state
            } else {
                stored = self.store.load(run_id)?;
                &stored
            };
            if Self::is_run_active(target) {
                return Err("Cannot delete a running execution".into());
            }
            cleanups.push((
                run_id.clone(),
                crate::cleanup::manifest(&self.root, &self.store, target, true)?,
            ));
        }
        // Validate the whole batch before either SQL deletion or filesystem I/O.
        self.store.delete_runs_with_cleanup_deferred(&cleanups)?;
        self.forget_deleted_runs(run_ids)
    }

    pub(crate) fn forget_deleted_runs(&mut self, run_ids: &[String]) -> Result<(), String> {
        if run_ids.contains(&self.state.run_id) {
            self.replace_state(Snapshot {
                mode: crate::model::CompileState {
                    config: self.state.settings_seed(),
                    ..Default::default()
                }.into(),
                ..Snapshot::default()
            })?;
            self.touch();
        }
        Ok(())
    }
}
