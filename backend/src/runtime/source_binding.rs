//! Pin a Run to the observed source and recheck it before supplying a worker.
use super::*;

impl Runtime {
    /// Resolved source binding of the current Run, when it has one.
    pub(crate) fn source_repository(&self) -> Result<Option<PathBuf>, String> {
        match self.state.effective_config() {
            Some(config) => Ok(Some(resolve_repository(&self.root, &config)?)),
            None => Ok(None),
        }
    }

    /// A plain-directory Run has no source snapshot until its first node
    /// dispatch. A pre-existing shared snapshot is still re-collected so
    /// Planner writes made after another Run's snapshot are included.
    pub(crate) fn job_source_is_fresh(&self, repository: &Path) -> Result<bool, String> {
        Ok(self.latest_source_head().is_empty()
            || workspace::shadow_repo_if_exists(repository)?.is_none())
    }

    /// Before SourceBranchBound, only the first source view proves the
    /// original checkout. A graph revision or a published result isn't it.
    pub(crate) fn source_binding(&self) -> Option<workspace::SourceBinding> {
        if let Some(branch) = &self.state.source_branch {
            return Some(workspace::SourceBinding::Branch(branch.clone()));
        }
        self.state
            .events
            .iter()
            .find_map(|event| match &event.kind {
                EventKind::SourceSnapshotted { head } if !head.is_empty() => {
                    Some(workspace::SourceBinding::Legacy(head.clone()))
                }
                _ => None,
            })
    }

    /// The checkout is part of the Run's publication target. A later source
    /// refresh must not silently redirect already sealed results.
    pub(super) fn record_source_snapshot(
        &self,
        events: &mut Vec<EventKind>,
        source: workspace::RunSource,
    ) -> Result<(), String> {
        if let Some(expected) = &self.state.source_branch {
            if source.branch.as_ref() != Some(expected) {
                return Err(format!(
                    "Source branch changed; restore {expected} before continuing"
                ));
            }
        } else if let Some(branch) = source.branch {
            events.push(EventKind::SourceBranchBound { branch });
        }
        events.push(EventKind::SourceSnapshotted { head: source.head });
        Ok(())
    }

    /// Record ownership, the `SourceSnapshotted` event and the
    /// resolved base on the Job. Must be called after the (lock-free) Git
    /// collection; it only needs a short runtime lock.
    pub(crate) fn record_job_source(
        &mut self,
        job: &mut Job,
        repository: &Path,
        head: &str,
        branch: Option<String>,
    ) -> Result<(), String> {
        self.remember_source(&job.run_id, repository)?;
        if head != self.latest_source_head() || branch.is_some() {
            let mut events = Vec::new();
            self.record_source_snapshot(
                &mut events,
                workspace::RunSource {
                    head: head.into(),
                    branch,
                },
            )?;
            self.emit_outputs(events)?;
        }
        let source_based =
            job.execution.before.is_empty() || job.execution.before == job.expected_source_head;
        job.expected_source_head = head.to_string();
        // A history edit or feedback repair pins its own base (the anchor or the
        // feedback source). `Started` clears `node.edit_execution_id` during
        // dispatch, so consult the immutable Job flags instead.
        let pinned = job.history_edit || job.feedback_workspace.is_some();
        if (!pinned && source_based) || job.execution.before.is_empty() {
            job.execution.before = head.to_string();
        }
        job.materialize_source = false;
        Ok(())
    }

    pub(super) fn remember_source(&self, run_id: &str, repository: &Path) -> Result<(), String> {
        let name = workspace::shadow_repo_dir(repository)?
            .file_name()
            .ok_or("Invalid shadow directory")?
            .to_string_lossy()
            .into_owned();
        self.store.remember_cleanup_targets(
            run_id,
            &BTreeSet::from([crate::cleanup::Target::Shadow {
                root: workspace::data_root(),
                name,
                source: Some(
                    crate::path_identity::actual_path(repository).unwrap_or_else(|_| {
                        repository
                            .canonicalize()
                            .unwrap_or_else(|_| repository.to_path_buf())
                    }),
                ),
            }]),
        )
    }

    /// Convenience entry for tests: collect and record in one step.
    #[cfg(test)]
    pub(crate) fn attach_job_source(
        &mut self,
        job: &mut Job,
        exclusions: &[String],
    ) -> Result<String, String> {
        let repository = resolve_repository(&self.root, &job.config)?;
        let fresh = self.job_source_is_fresh(&repository)?;
        let workspace::RunSource { head, branch } = workspace::collect_run_source(
            &repository,
            exclusions,
            fresh,
            self.source_binding().as_ref(),
        )
        .map_err(crate::source_error::SourceError::into_message)?;
        self.record_job_source(job, &repository, &head, branch)?;
        Ok(head)
    }
}
