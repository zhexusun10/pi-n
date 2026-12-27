//! Multi-root E is a storage format, not a new execution/publication mode.
use super::*;
use crate::workspace_files::RootScope;

type Layouts = BTreeMap<String, RootScope>;

impl Environments {
    pub(super) fn root_layouts_for_launch(
        &self,
        launch: &LaunchConfig,
    ) -> Result<Option<Layouts>, String> {
        if !self.config.discovery || !self.config.launch.state_bound() {
            return Ok(None);
        }
        let mut scopes = BTreeMap::from([("state".to_string(), self.config.scopes.clone())]);
        for scope in launch.owned_scopes.iter().flatten() {
            scopes
                .entry(scope.root.clone())
                .or_insert_with(Vec::new)
                .push(scope.path.clone());
        }
        if let Some(binding) = &launch.environment {
            scopes
                .entry(self.scope_root(launch).into())
                .or_insert_with(Vec::new)
                .push(binding.prefix.clone());
        }
        Ok(Some(
            scopes
                .into_iter()
                .map(|(label, scopes)| {
                    let caches = if label == "state" {
                        self.config.caches.clone()
                    } else {
                        Vec::new()
                    };
                    (label, RootScope::normalized(scopes, caches))
                })
                .collect(),
        ))
    }

    pub(super) fn snapshot_layouts(
        &self,
        result: &CompositeResult,
    ) -> Result<Option<Layouts>, String> {
        let launch = self.load_launch(&result.launch_ref)?;
        let recorded = self.files.root_layouts(&result.environment_ref)?;
        // Initialization has no slot yet. Once materialized, a discovery
        // snapshot must cover every root owned by its launch.
        let expected = if result.layout.is_some() {
            self.root_layouts_for_launch(&launch)?
        } else {
            None
        };
        if recorded != expected {
            return Err("Unsupported environment snapshot: root/scope coverage differs from its recorded launch; refusing partial restoration".into());
        }
        Ok(recorded)
    }

    pub(super) fn snapshot_targets(
        &self,
        path: &Path,
        layouts: &Layouts,
    ) -> Result<BTreeMap<String, PathBuf>, String> {
        layouts
            .keys()
            .map(|root| {
                let path = match root.as_str() {
                    "workspace" => path.to_path_buf(),
                    "state" => self.state_root(path)?,
                    _ => return Err("Unsupported environment snapshot root".into()),
                };
                Ok((root.clone(), path))
            })
            .collect()
    }

    /// Derive root paths without creating S or requiring W to exist on disk.
    /// Used by read-only preflight before missing-W reconstruction.
    pub(super) fn snapshot_target_paths(
        &self,
        path: &Path,
        layouts: &Layouts,
    ) -> Result<BTreeMap<String, PathBuf>, String> {
        layouts
            .keys()
            .map(|root| {
                let path = match root.as_str() {
                    "workspace" => path.to_path_buf(),
                    "state" => self.state_root_path(path)?,
                    _ => return Err("Unsupported environment snapshot root".into()),
                };
                Ok((root.clone(), path))
            })
            .collect()
    }

    /// A launch alone is not recovery evidence. New manifests can restore both
    /// roots only if their recorded coverage contains all previous ownership.
    pub(crate) fn validate_history_result_at(
        &self,
        path: &Path,
        selected: &CompositeResult,
        previous: &str,
    ) -> Result<(), String> {
        self.validate_history_result_impl(Some(path), selected, previous)
    }

    fn validate_history_result_impl(
        &self,
        path: Option<&Path>,
        selected: &CompositeResult,
        previous: &str,
    ) -> Result<(), String> {
        self.validate_result_metadata(selected)?;
        let Some(target) = self.snapshot_layouts(selected)? else {
            return self.validate_history_scopes_impl(path, &selected.launch_ref, previous);
        };
        let targets = path
            .map(|path| self.snapshot_target_paths(path, &target))
            .transpose()?;
        let before = self.load_launch(previous)?;
        let before = self
            .root_layouts_for_launch(&before)?
            .ok_or("Missing root-qualified environment ownership")?;
        for (label, layout) in before {
            let root_path = targets
                .as_ref()
                .and_then(|map| map.get(&label))
                .map(PathBuf::as_path);
            for scope in layout.scopes {
                if !target.get(&label).is_some_and(|target| {
                    root_path.map_or_else(
                        || target.covers(&scope),
                        |root| target.covers_at(root, &scope),
                    )
                }) {
                    return Err(format!("Historical rollback lacks captured coverage for {label}:{scope}; refusing partial restoration"));
                }
            }
        }
        Ok(())
    }

    /// Native worker preflight, before Runtime resets project code. Actor-side
    /// checks remain manifest-only; this validates every stored byte and target.
    pub(crate) fn preflight_history_result(
        &self,
        path: &Path,
        selected: &CompositeResult,
        previous: &str,
    ) -> Result<(), String> {
        self.validate_history_result_at(path, selected, previous)?;
        self.preflight_runtime_evidence(path, selected)?;
        if let Some(layouts) = self.snapshot_layouts(selected)? {
            if self.baseline()? != selected.domain {
                return Err("Native baseline/domain changed; refusing unsafe historical environment restoration".into());
            }
            self.files.preflight_roots(
                &self.snapshot_targets(path, &layouts)?,
                &selected.environment_ref,
            )
        } else {
            self.validate_result(selected)
        }
    }

    /// Native worker only. This needs no live interpreter and can run before
    /// a missing W is reconstructed or project code is reset.
    /// Unbound launches have no file evidence.
    pub(crate) fn preflight_runtime_evidence(
        &self,
        path: &Path,
        selected: &CompositeResult,
    ) -> Result<(), String> {
        self.preflight_runtime_evidence_phase(path, selected, false)
    }

    /// Native worker only, with the exact project codeRef about to be restored.
    /// No user input declaration: both the files and the commit are already
    /// selected immutable execution evidence. Normal launches keep their rules.
    pub(crate) fn preflight_project_runtime_evidence(
        &self,
        source: &Path,
        code_ref: &str,
        selected: &CompositeResult,
    ) -> Result<(), String> {
        self.validate_result_metadata(selected)?;
        let launch = self.load_launch(&selected.launch_ref)?;
        if let Some(binding) = &launch.environment {
            binding.runtime_evidence.preflight_project_code(
                &self.scoped_files(&selected.launch_ref)?,
                &selected.environment_ref,
                self.scope_root(&launch),
                source,
                code_ref,
            )?;
        }
        Ok(())
    }

    /// Called only after Runtime's existing codeRef preparation, before E writes.
    pub(super) fn preflight_prepared_runtime_evidence(
        &self,
        path: &Path,
        selected: &CompositeResult,
    ) -> Result<(), String> {
        self.preflight_runtime_evidence_phase(path, selected, true)
    }

    fn preflight_runtime_evidence_phase(
        &self,
        path: &Path,
        selected: &CompositeResult,
        project_ready: bool,
    ) -> Result<(), String> {
        self.validate_result_metadata(selected)?;
        let launch = self.load_launch(&selected.launch_ref)?;
        let Some(binding) = &launch.environment else {
            return Ok(());
        };
        let evidence = &binding.runtime_evidence;
        if !selected
            .layout
            .as_deref()
            .is_some_and(|layout| crate::path_identity::same_path(path, Path::new(layout)))
        {
            return Err("Native runtime evidence belongs to another or missing physical layout; no cross-layout reconstruction is authorized".into());
        }
        let mut roots = BTreeMap::from([("workspace".into(), path.to_path_buf())]);
        if self.config.launch.state_bound() {
            // Derive the recorded slot's S without creating it or needing W to
            // exist. Do not use another slot/root to supply cache/native bytes.
            let state = crate::workspace_state::process_root(path)?;
            let run = path.parent().ok_or("Missing native workspace owner")?;
            if run.is_dir() {
                real_child_path(run, &state, false)?;
            }
            roots.insert("state".into(), state);
        }
        let files = self.scoped_files_at(Some(path), &selected.launch_ref)?;
        if project_ready {
            evidence.preflight_prepared(
                &files,
                &selected.environment_ref,
                self.scope_root(&launch),
                &roots,
            )
        } else {
            evidence.preflight(
                &files,
                &selected.environment_ref,
                self.scope_root(&launch),
                &roots,
            )
        }
    }

    pub(crate) fn same_business_prefix_contents(
        &self,
        left: &CompositeResult,
        right: &CompositeResult,
        prefix: &str,
    ) -> Result<bool, String> {
        let launch = self.load_launch(&left.launch_ref)?;
        self.files.same_scope_contents(
            &left.environment_ref,
            &right.environment_ref,
            prefix,
            self.scope_root(&launch),
        )
    }
}
