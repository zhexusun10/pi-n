//! Pin repair evidence before Pi runs. Later validation turns may see a
//! changed index or no MERGE_HEAD, but must still satisfy the original merge.
use super::{workspace, Execution, Path, Uuid};
use crate::graph_merge::{
    finish_merge_checked_paths, git, pending, unmerged_paths,
    validate_bound_post_commit_resolution, ResolutionError, ResolutionIndex,
};
use std::path::PathBuf;

enum Resolution {
    Source,
    Pending {
        incoming: String,
        paths: Vec<String>,
    },
    Retained,
}

struct Repair<'a> {
    execution: &'a str,
    run: String,
}

pub(super) struct Checkout<'a> {
    pub path: PathBuf,
    pub before: String,
    source: &'a Path,
    exclusions: &'a [String],
    resolution: Resolution,
    repair: Option<Repair<'a>>,
    view: Option<workspace::MergerGitView>,
}

impl<'a> Checkout<'a> {
    pub(super) fn initial(
        path: &Path,
        source: &'a Path,
        exclusions: &'a [String],
    ) -> Result<Self, String> {
        Self::open(path, source, exclusions, None)
    }

    pub(super) fn continuation(
        execution: &'a Execution,
        source: &'a Path,
        run: Option<&str>,
        exclusions: &'a [String],
    ) -> Result<Self, String> {
        Self::open(
            Path::new(&execution.worktree),
            source,
            exclusions,
            Some((execution, run)),
        )
    }

    fn open(
        path: &Path,
        source: &'a Path,
        exclusions: &'a [String],
        continuation: Option<(&'a Execution, Option<&str>)>,
    ) -> Result<Self, String> {
        let direct = continuation.is_some_and(|(execution, _)| execution.before.is_empty());
        // A delivered publication can return through another spelling of
        // the source. Never canonicalize away a link in a managed slot or
        // let a private repair use this exception, even with a missing HEAD.
        let source_followup = direct
            && continuation.is_some_and(|(execution, _)| execution.is_publication_merger())
            && !workspace::private_slot_layout(path);
        if path != source && !source_followup {
            workspace::check_private_slot(path)?;
        }
        let path = path.canonicalize().map_err(|e| e.to_string())?;
        let private = !crate::path_identity::same_path(&path, source);
        if direct && private {
            return Err("Private Merger repair requires its recorded Git input".into());
        }
        if let Some((execution, _)) = continuation {
            if !direct && git(&path, &["rev-parse", "HEAD"])? != execution.before {
                return Err("Merger workspace HEAD changed after admission".into());
            }
        }
        // A resumed bound view retains the Merger's own pending edits.
        let view = if private {
            if continuation.is_none() || !crate::workspace_view::is_bound(&path) {
                crate::workspace_view::prepare_conflicts_scoped(source, &path, exclusions)?;
            }
            Some(workspace::MergerGitView::open(&path)?)
        } else {
            None
        };
        let before = match continuation {
            Some((execution, _)) => execution.before.clone(),
            None => git(&path, &["rev-parse", "HEAD"])?,
        };
        let resolution = if direct {
            Resolution::Source
        } else if let Some(incoming) = pending(&path) {
            let mut paths = unmerged_paths(&path)?;
            if paths.is_empty() && continuation.is_some() {
                paths = crate::workspace_view::merge_input_paths(&path)?;
            }
            Resolution::Pending { incoming, paths }
        } else if continuation.is_some() {
            Resolution::Retained
        } else {
            return Err("No pending merge to resolve".into());
        };
        let repair = continuation.and_then(|(execution, run)| {
            let run = run.or_else(|| {
                path.parent()?
                    .file_name()?
                    .to_str()
                    .filter(|id| Uuid::parse_str(id).is_ok())
            })?;
            Some(Repair {
                execution: &execution.id,
                run: run.to_owned(),
            })
        });
        Ok(Self {
            path,
            before,
            source,
            exclusions,
            resolution,
            repair,
            view,
        })
    }

    fn pin_repair(&self) -> Result<(), ResolutionError> {
        let repair = self
            .repair
            .as_ref()
            .ok_or("Merger snapshots require a Run identity")?;
        workspace::snapshot_merger_scoped(
            &self.path,
            self.source,
            Some(&repair.run),
            repair.execution,
            self.exclusions,
        )?;
        Ok(())
    }

    pub(super) fn validate(&self) -> Result<(), ResolutionError> {
        if matches!(self.resolution, Resolution::Source) {
            return Ok(());
        }
        let path = &self.path;
        crate::workspace_view::import_resolution_scoped(path, self.exclusions)?;
        if let Resolution::Pending { incoming, paths } = &self.resolution {
            finish_merge_checked_paths(
                path,
                incoming,
                self.exclusions,
                true,
                ResolutionIndex::Imported,
                paths,
                Some(&self.before),
            )?;
            if crate::workspace_view::is_bound(path) {
                crate::workspace_view::seal_prepared_scoped(
                    path,
                    self.source,
                    self.exclusions,
                    None,
                )?;
            }
            if self.repair.is_some() && self.view.is_some() {
                self.pin_repair()?;
            }
        } else if crate::workspace_view::is_bound(path) {
            validate_bound_post_commit_resolution(path, &self.before)?;
            self.pin_repair()?;
            crate::workspace_view::clear_merge_patch_evidence(path)?;
        } else if !workspace::repository_status(path, self.exclusions)?.is_empty() {
            return Err(ResolutionError::Repair(
                "Merger left uncommitted changes; commit or discard them".into(),
            ));
        }
        Ok(())
    }

    pub(super) fn head(&self) -> Result<String, String> {
        match self.resolution {
            Resolution::Source => Ok(String::new()),
            _ => git(&self.path, &["rev-parse", "HEAD"]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn merger_source_alias_is_not_a_redirected_private_slot() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("源项目 Café # %");
        fs::create_dir(&source).unwrap();
        let alias = temp.path().join("source-link");
        crate::path_safety::directory_link(&source, &alias);
        let mut execution: Execution = serde_json::from_value(serde_json::json!({
            "id":"followup", "node":"merger", "mergerTarget": crate::model::MergerTarget::Publication, "attempt":2, "revision":1,
            "sessionId":"session", "worktree":alias, "before":"", "status":"running", "startedAt":1
        })).unwrap();
        let checkout = Checkout::continuation(&execution, &source, None, &[]).unwrap();
        assert_eq!(checkout.path, source.canonicalize().unwrap());
        assert!(checkout.view.is_none());
        assert_eq!(checkout.head().unwrap(), "");
        drop(checkout);

        // The label is untrusted. Only the recorded target can authorize the source.
        execution.node = "merge:join".into();
        assert!(Checkout::continuation(&execution, &source, None, &[]).is_ok());
        execution.merger_target = Some(crate::model::MergerTarget::Node("join".into()));
        assert!(Checkout::continuation(&execution, &source, None, &[]).is_err());
        execution.node = "merger".into();
        assert!(Checkout::continuation(&execution, &source, None, &[]).is_err());
        execution.merger_target = Some(crate::model::MergerTarget::Publication);
        let other = temp.path().join("unrelated");
        fs::create_dir(&other).unwrap();
        let foreign = temp.path().join("other-link");
        crate::path_safety::directory_link(&other, &foreign);
        execution.worktree = foreign.to_string_lossy().into_owned();
        assert!(Checkout::continuation(&execution, &source, None, &[]).is_err());

        // An alias cannot turn a private checkout into a source launch.
        let slot = temp.path().join(".pi-n-worktrees")
            .join(Uuid::new_v4().to_string()).join("slot");
        fs::create_dir_all(slot.parent().unwrap()).unwrap();
        crate::path_safety::directory_link(&source, &slot);
        execution.worktree = slot.to_string_lossy().into_owned();
        for before in ["", "pinned"] {
            execution.before = before.into();
            let error = Checkout::continuation(&execution, &source, None, &[]).err().unwrap();
            assert!(error.contains("redirected private workspace"), "{error}");
        }
    }
}
