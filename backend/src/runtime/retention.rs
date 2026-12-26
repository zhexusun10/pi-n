//! Retention and cleanup of private workspace slots, environments and source snapshots.
use crate::model::RunPhase;
use super::*;

impl Runtime {
    /// Keep sessions for follow-ups, but persist workspace cleanup before any
    /// removal. Failed cleanup is retried without relying on a source binding.
    pub fn cleanup_worktrees(&self) -> Result<(), String> {
        self.cleanup_worktrees_inner(false)
    }

    /// Completion retires paths under the Run lock; recursive deletion belongs
    /// to the background cleanup worker, with independent durable receipts.
    pub(crate) fn defer_cleanup_worktrees(&self) -> Result<(), String> {
        self.cleanup_worktrees_inner(true)
    }

    fn cleanup_worktrees_inner(&self, defer: bool) -> Result<(), String> {
        if self.state.run_id.is_empty() {
            return Ok(());
        }
        if (self.batch_workspaces() && self.active())
            || crate::cleanup::retains_workspaces(&self.root, &self.state)
        {
            return Ok(());
        }
        let mut targets = self.store.owned_cleanup_targets(&self.state.run_id)?;
        targets.retain(|target| matches!(target, crate::cleanup::Target::Workspace { .. }));
        // Queue before collecting/validating filesystem metadata. A temporarily
        // unreadable legacy marker or linked root must not lose the retry.
        let manifest = crate::cleanup::Manifest {
            targets,
            sequence: Some(self.state.events.last().map_or(0, |event| event.sequence)),
            ..Default::default()
        };
        self.store.enqueue_cleanup(&self.state.run_id, &manifest)?;
        if defer {
            self.retry_cleanup_deferred(&self.state.run_id)
        } else {
            self.retry_cleanup(&self.state.run_id)
        }
    }

    pub(crate) fn retry_cleanup_deferred(&self, run_id: &str) -> Result<(), String> {
        if let Some(task) = self.store.cleanup_task(run_id)? {
            crate::cleanup::retire_workspaces(&self.root, &self.store, &task)?;
        }
        Ok(())
    }

    /// Between batches (for example after an intermediate `PublicationCompleted`
    /// in a `4 -> 1` or `8 -> 4` pipeline), asynchronously retire idle private
    /// slots that are no longer needed by live writers, recovery, feedback,
    /// bound fixed-layout environments, or the immediately ready private batch.
    pub(crate) fn retire_idle_workspace_slots(&self) -> Result<(), String> {
        if !self.batch_workspaces()
            || self.state.run_id.is_empty()
            || uuid::Uuid::parse_str(&self.state.run_id).is_err()
        {
            return Ok(());
        }
        if matches!(
            self.state.phase,
            RunPhase::Planning | RunPhase::Publishing | RunPhase::Merging | RunPhase::LaunchingResult
        ) || self
            .state
            .publication
            .as_ref()
            .is_some_and(|publication| publication.status != "completed")
        {
            return Ok(());
        }
        if let Some(policy) = self
            .state
            .config
            .as_ref()
            .and_then(|config| config.environment.as_ref())
        {
            if !policy.discovery {
                return Ok(());
            }
        }
        let mut parents = BTreeSet::new();
        if let Ok(parent) = workspace::workspaces_parent(&self.root)
            .canonicalize()
            .map(|resolved| crate::path_identity::actual_path(&resolved).unwrap_or(resolved))
        {
            parents.insert(parent);
        }
        for target in self.store.owned_cleanup_targets(&self.state.run_id)? {
            if let crate::cleanup::Target::Workspace {
                parent,
                bucket,
                owner,
                checkout: None,
            } = target
            {
                if bucket == ".pi-n-worktrees" && owner == self.state.run_id {
                    if let Ok(resolved) = parent.canonicalize().map(|resolved| {
                        crate::path_identity::actual_path(&resolved).unwrap_or(resolved)
                    }) {
                        parents.insert(resolved);
                    }
                }
            }
        }
        let protected_layouts = self.retained_environment_layouts()?;
        let protected_sources = self.store.cleanup_sources()?;
        let mut idle_slots = Vec::new();
        let mut publication_dirs = Vec::new();
        let mut touched_run_roots = BTreeSet::new();
        for parent in parents {
            let run_root = parent.join(".pi-n-worktrees").join(&self.state.run_id);
            let Ok(meta) = fs::symlink_metadata(&run_root) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("Refusing linked Run workspace root".into());
            }
            for entry in fs::read_dir(&run_root).map_err(|error| error.to_string())? {
                let entry = entry.map_err(|error| error.to_string())?;
                if !entry
                    .file_type()
                    .map_err(|error| error.to_string())?
                    .is_dir()
                {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if !crate::cleanup::valid_workspace_checkout(&name) {
                    continue;
                }
                let Some(path) =
                    crate::path_safety::real_child_path(&run_root, &entry.path(), false)?
                else {
                    continue;
                };
                if protected_sources
                    .iter()
                    .any(|source| crate::workspace::scope_contains(source, &path))
                {
                    continue;
                }
                if crate::cleanup::is_publication_workspace_checkout(&name) {
                    if self.publication_dir_retirable(&run_root, &name, &path) {
                        publication_dirs.push((parent.clone(), run_root.clone(), name, path));
                    }
                    continue;
                }
                if self.allocation_workspace_reserved(&path, None) {
                    continue;
                }
                let key = crate::path_identity::path_key(&path);
                if protected_layouts.contains(&key) {
                    continue;
                }
                idle_slots.push((parent.clone(), run_root.clone(), name, path));
            }
        }
        let retire_one = |parent: &Path, slot_name: String, slot_path: &Path| -> Result<(), String> {
            if let Ok(digest) = crate::workspace_state::slot_digest(slot_path) {
                let git_target = crate::cleanup::Target::workspace_checkout(
                    parent,
                    &self.state.run_id,
                    format!(".pi-n-git/{digest}.git"),
                );
                let _ = crate::cleanup::detached::retire(
                    &self.root,
                    &self.store,
                    &self.state.run_id,
                    &git_target,
                );
                let state_target = crate::cleanup::Target::workspace_checkout(
                    parent,
                    &self.state.run_id,
                    format!(".pi-n-state/{digest}"),
                );
                let _ = crate::cleanup::detached::retire(
                    &self.root,
                    &self.store,
                    &self.state.run_id,
                    &state_target,
                );
            }
            let slot_target = crate::cleanup::Target::workspace_checkout(
                parent,
                &self.state.run_id,
                slot_name,
            );
            crate::cleanup::detached::retire(
                &self.root,
                &self.store,
                &self.state.run_id,
                &slot_target,
            )
        };
        if !idle_slots.is_empty() {
            idle_slots.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.0.cmp(&b.0)));
            let keep_hot = self.next_private_batch_hot_slots();
            for (parent, run_root, slot_name, slot_path) in idle_slots.into_iter().skip(keep_hot) {
                retire_one(&parent, slot_name, &slot_path)?;
                touched_run_roots.insert(run_root);
            }
        }
        for (parent, run_root, name, path) in publication_dirs {
            retire_one(&parent, name, &path)?;
            touched_run_roots.insert(run_root);
        }
        for run_root in touched_run_roots {
            for container in [".pi-n-git", ".pi-n-state"] {
                let dir = run_root.join(container);
                if fs::read_dir(&dir)
                    .ok()
                    .is_some_and(|mut entries| entries.next().is_none())
                {
                    let _ = fs::remove_dir(&dir);
                }
            }
        }
        Ok(())
    }

    fn publication_dir_retirable(&self, run_root: &Path, name: &str, path: &Path) -> bool {
        let base_path = if let Some(stem) = name.strip_suffix(".publication") {
            run_root.join(stem)
        } else {
            path.to_path_buf()
        };
        if self.workspace_reserved(path, None) || self.workspace_reserved(&base_path, None) {
            return false;
        }
        let matches_path = |merger: &Execution| {
            Self::same_workspace_path(Path::new(&merger.worktree), path)
                || Self::same_workspace_path(Path::new(&merger.worktree), &base_path)
        };
        if self
            .state
            .mergers
            .iter()
            .any(|merger| merger.status == "running" && matches_path(merger))
            || self
                .state
                .mergers
                .iter()
                .rev()
                .find(|merger| matches_path(merger))
                .is_some_and(|latest| latest.status == "failed")
        {
            return false;
        }
        let journal_root = if name.ends_with(".publication") {
            path.to_path_buf()
        } else if name.starts_with("publication-files-") {
            run_root.join(format!("{name}.publication"))
        } else {
            return true;
        };
        crate::cleanup::publication_journal_settled(&journal_root)
    }

    /// Prune obsolete environment snapshots (`versions/`, `blobs/`, `launches/`)
    /// after a Graph Run settles. Recorded inputs/results remain roots even
    /// when a later batch supersedes them; only unreferenced captures are garbage.
    pub(crate) fn plan_stale_environment_snapshot_prune(
        &self,
    ) -> Option<(crate::environment::Environments, BTreeSet<String>, BTreeSet<String>)> {
        if !self.batch_workspaces()
            || self.state.phase != RunPhase::Completed
            || self.active()
            || !self.state.pending_feedback.is_empty()
            || self
                .state
                .nodes
                .values()
                .any(|node| node.status != "completed")
            || self
                .state
                .result_execution
                .as_ref()
                .is_some_and(|execution| matches!(execution.status.as_str(), "running" | "failed"))
        {
            return None;
        }
        let policy = self
            .state
            .config
            .as_ref()
            .and_then(|config| config.environment.as_ref())?;
        let env_dir = self.root.join("environments").join(&self.state.run_id);
        if !env_dir.is_dir() {
            return None;
        }
        let store =
            crate::environment::Environments::new(&self.root, &self.state.run_id, policy).ok()?;
        let mut retained_env_refs = BTreeSet::new();
        let mut retained_launch_refs = BTreeSet::new();
        let mut results = Vec::new();
        results.extend(self.state.environment_baseline.iter());
        for execution in self.state.executions.iter().chain(&self.state.mergers) {
            results.extend(execution.input.iter().chain(execution.result.iter()));
        }
        results.extend(
            self.state
                .nodes
                .values()
                .filter_map(|node| node.result.as_ref()),
        );
        if let Some(execution) = &self.state.result_execution {
            results.push(&execution.input);
            results.extend(execution.result.iter());
        }
        if let Some(descriptor) = &self.state.published_result {
            results.push(&descriptor.result);
            results.extend(descriptor.entries.iter().map(|entry| &entry.result));
        }
        // The latest projection can replace prior result launches and Planner
        // captures. Their append-only events still own the historical evidence.
        for event in &self.state.events {
            match &event.kind {
                EventKind::EnvironmentInitialized { result }
                | EventKind::ExecutionInputRecorded { input: result, .. }
                | EventKind::ExecutionResultRecorded { result, .. }
                | EventKind::ResultExecutionStarted { input: result, .. }
                | EventKind::ResultExecutionPrepared { input: result }
                | EventKind::PlannerWorkspaceSnapshotted {
                    result: Some(result),
                    ..
                } => {
                    results.push(result);
                }
                EventKind::ResultPublished { descriptor }
                | EventKind::ResultExecutionFinished { descriptor } => {
                    results.push(&descriptor.result);
                    results.extend(descriptor.entries.iter().map(|entry| &entry.result));
                }
                EventKind::Started { execution, .. } | EventKind::MergerStarted { execution } => {
                    results.extend(execution.input.iter().chain(execution.result.iter()));
                }
                _ => {}
            }
        }
        for result in results {
            let refs = std::iter::once((&result.environment_ref, &result.launch_ref)).chain(
                result.inheritance.iter().flat_map(|inheritance| {
                    inheritance
                        .inputs
                        .iter()
                        .map(|input| (&input.environment_ref, &input.launch_ref))
                }),
            );
            for (environment_ref, launch_ref) in refs {
                if !environment_ref.is_empty() {
                    retained_env_refs.insert(environment_ref.clone());
                }
                if !launch_ref.is_empty() {
                    retained_launch_refs.insert(launch_ref.clone());
                }
            }
        }
        Some((store, retained_env_refs, retained_launch_refs))
    }

    pub(crate) fn prune_stale_environment_snapshots(&self) -> Result<usize, String> {
        let Some((store, retained_env_refs, retained_launch_refs)) =
            self.plan_stale_environment_snapshot_prune()
        else {
            return Ok(0);
        };
        store.prune_unreferenced_snapshots(&retained_env_refs, &retained_launch_refs)
    }

    fn next_private_batch_hot_slots(&self) -> usize {
        let Some(config) = self.state.config.as_ref() else {
            return 0;
        };
        let planned = self.state.planner_workspaces();
        if !planned && !config.isolate_parallel_nodes {
            return 0;
        }
        let ready: Vec<&str> = self
            .state
            .graph
            .nodes
            .iter()
            .filter(|node| {
                if planned && node.isolated_workspace != Some(true) {
                    return false;
                }
                let Some(state) = self.state.nodes.get(&node.id) else {
                    return false;
                };
                if matches!(state.status.as_str(), "completed" | "running") {
                    return false;
                }
                self.state.graph.edges.iter().all(|edge| {
                    edge.feedback
                        || edge.to != node.id
                        || self
                            .state
                            .nodes
                            .get(&edge.from)
                            .is_some_and(|parent| parent.status == "completed")
                })
            })
            .map(|node| node.id.as_str())
            .collect();
        if planned || config.isolates_batch(ready.len()) {
            ready.len()
        } else {
            ready
                .iter()
                .filter(|node| self.state.private_batch.iter().any(|member| member == **node))
                .count()
        }
    }

    fn retained_environment_layouts(&self) -> Result<BTreeSet<String>, String> {
        let mut retained = BTreeSet::new();
        if let Some(execution) = self
            .state
            .result_execution
            .as_ref()
            .filter(|e| matches!(e.status.as_str(), "running" | "failed"))
        {
            if let Some(layout) = execution.input.layout.as_deref() {
                if let Ok(path) = Path::new(layout).canonicalize() {
                    retained.insert(crate::path_identity::path_key(&path));
                }
            }
        }
        let Some(policy) = self
            .state
            .config
            .as_ref()
            .and_then(|config| config.environment.as_ref())
        else {
            return Ok(retained);
        };
        let store = self.environments()?;
        let needs_layout = |result: &crate::environment::CompositeResult| -> bool {
            let Some(store) = store.as_ref() else {
                return true;
            };
            store
                .requires_fixed_layout(&result.launch_ref)
                .unwrap_or(true)
        };
        if let Some(descriptor) = self.state.published_result.as_ref() {
            if self.require_current_batch_result().is_ok() {
                for result in std::iter::once(&descriptor.result)
                    .chain(descriptor.entries.iter().map(|entry| &entry.result))
                {
                    if needs_layout(result) {
                        if let Some(layout) = result.layout.as_deref() {
                            if let Ok(path) = Path::new(layout).canonicalize() {
                                retained.insert(crate::path_identity::path_key(&path));
                            }
                        }
                    }
                }
            }
        }
        for edge in &self.state.graph.edges {
            if edge.feedback {
                continue;
            }
            if !self
                .state
                .nodes
                .get(&edge.to)
                .is_some_and(|child| child.status != "completed")
            {
                continue;
            }
            let Some(parent) = self.state.nodes.get(&edge.from) else {
                continue;
            };
            let Some(result) = parent.result.as_ref() else {
                continue;
            };
            if !policy.discovery || needs_layout(result) {
                if let Some(layout) = result.layout.as_deref() {
                    if let Ok(path) = Path::new(layout).canonicalize() {
                        retained.insert(crate::path_identity::path_key(&path));
                    }
                }
            }
        }
        Ok(retained)
    }

    pub fn retry_cleanup(&self, run_id: &str) -> Result<(), String> {
        if let Some(task) = self.store.cleanup_task(run_id)? {
            crate::cleanup::attempt(&self.root, &self.store, &task)?;
        }
        Ok(())
    }

    /// A completed Graph Run may release its source snapshot after successful
    /// publication when no other non-Serial Run needs the same source. A later
    /// Graph dispatch recreates the shadow from the current source files.
    /// Failed, interrupted, paused and still-publishing Runs keep the snapshot
    /// for retry and evidence.
    pub(crate) fn shadow_reclaimable(&self, repository: &Path) -> Result<bool, String> {
        if self.is_serial()
            || self.state.phase != RunPhase::Completed
            || self.state.published_head.is_none()
        {
            return Ok(false);
        }
        let Some(shadow) = workspace::shadow_repo_if_exists(repository)? else {
            return Ok(false);
        };
        Ok(!self.store.is_shadow_repo_referenced(&shadow)?)
    }

    /// Reclaim this Graph Run's source snapshot after publication/completion.
    /// Failed, interrupted and paused Runs keep it for retry and evidence.
    /// A later Graph dispatch recreates a fresh source snapshot when needed.
    pub fn reclaim_shadow(&self, repository: &Path) -> Result<(), String> {
        if self.shadow_reclaimable(repository)? {
            workspace::remove_shadow_repo_if(repository, |shadow| {
                Ok(!self.store.is_shadow_repo_referenced(shadow)?)
            })?;
        }
        Ok(())
    }
}
