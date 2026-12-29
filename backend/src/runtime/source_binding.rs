//! Pin a Run to the observed source and recheck it before supplying a worker.
use super::*;

impl Runtime {
    /// Resolved source binding of the current Run, when it has one.
    pub(crate) fn source_repository(&self) -> Result<Option<PathBuf>, String> {
        self.state.execution_config()
            .map(|config| resolve_repository(&self.root, &config))
            .transpose()
    }

    pub(crate) fn source_binding(&self) -> Option<workspace::SourceBinding> {
        if let Some(branch) = &self.state.mode.compile_view().source_branch {
            return Some(workspace::SourceBinding::Branch(branch.clone()));
        }
        self.state.events.iter().any(|event| matches!(
            &event.kind, EventKind::SourceSnapshotted { head } if !head.is_empty()
        )).then_some(workspace::SourceBinding::Plain)
    }

    /// The checkout is part of the Run's publication target. A later source
    /// refresh must not silently redirect already sealed results.
    pub(super) fn record_source_snapshot(
        &self,
        events: &mut Vec<EventKind>,
        source: workspace::RunSource,
    ) -> Result<(), String> {
        if let Some(expected) = &self.state.mode.compile_view().source_branch {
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

}
