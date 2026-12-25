//! Physical workspace slot ownership, selection and reclamation.
use super::*;

impl Runtime {
    pub(super) fn run_workspace_root(&self) -> PathBuf {
        workspace::workspaces_parent(&self.root)
            .join(".pi-n-worktrees")
            .join(&self.state.run_id)
    }

    pub(super) fn fresh_workspace_path(&self, node_name: &str) -> String {
        let root = self.run_workspace_root();
        let raw = crate::compiler::node_id(node_name);
        let lower = raw.to_ascii_lowercase();
        let base = if lower.starts_with("publication-") || raw.starts_with('.') {
            format!("n-{raw}")
        } else {
            raw
        };
        let slot_name_under_root = |path: &str| {
            let path = Path::new(path);
            path.parent()
                .filter(|parent| Self::same_workspace_path(parent, &root))
                .and_then(|_| path.file_name())
                .map(|name| name.to_string_lossy().to_ascii_lowercase())
        };
        let mut used: BTreeSet<String> = self
            .state
            .executions
            .iter()
            .chain(&self.state.mergers)
            .filter_map(|execution| slot_name_under_root(&execution.worktree))
            .chain(
                self.state
                    .planning
                    .as_ref()
                    .and_then(|planning| planning.worktree.as_deref())
                    .and_then(&slot_name_under_root),
            )
            .chain(
                self.state
                    .result_execution
                    .as_ref()
                    .and_then(|execution| execution.input.layout.as_deref())
                    .and_then(&slot_name_under_root),
            )
            .collect();
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.filter_map(Result::ok) {
                used.insert(entry.file_name().to_string_lossy().to_ascii_lowercase());
            }
        }
        let mut suffix: usize = 1;
        loop {
            let name = if suffix == 1 {
                base.clone()
            } else {
                format!("{base}-{suffix}")
            };
            let candidate = root.join(&name);
            if !used.contains(&name.to_ascii_lowercase())
                && fs::symlink_metadata(&candidate).is_err()
            {
                return workspace::normalize_workspace_display_path(&candidate);
            }
            suffix += 1;
        }
    }

    pub(super) fn existing_workspace_paths(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(self.run_workspace_root()) else {
            return Vec::new();
        };
        entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name();
                if name == ".files"
                    || name == ".pi-n-git"
                    || name == ".pi-n-state"
                    || name.to_string_lossy().starts_with("publication-")
                {
                    return None;
                }
                entry
                    .file_type()
                    .ok()
                    .filter(|kind| kind.is_dir())
                    .map(|_| {
                        PathBuf::from(workspace::normalize_workspace_display_path(&entry.path()))
                    })
            })
            .collect()
    }

    pub(crate) fn path_is_running(&self, path: &Path) -> bool {
        self.state.path_is_running(path)
    }

    pub(super) fn workspace_has_head(&self, path: &Path, head: &str) -> bool {
        path.is_dir()
            && workspace::git(path, &["rev-parse", "HEAD"]).is_ok_and(|actual| actual == head)
    }

    pub(super) fn workspace_reserved(&self, path: &Path, owner: Option<&str>) -> bool {
        if self.path_is_running(path) {
            return true;
        }
        if self.state.batch_handoff.is_some() && self.state.publication.as_ref().is_some_and(|p| {
            self.state.executions.iter().any(|e| {
                e.after.as_ref().is_some_and(|head| p.heads.contains(head))
                    && Self::same_workspace_path(Path::new(&e.worktree), path)
            })
        }) {
            return true;
        }
        // Legacy Planner turns could write to multiple private slots. Never
        // recycle those workspaces while their writes may still need recovery.
        if let Some(planning) = self
            .state
            .planning
            .as_ref()
            .filter(|planning| matches!(planning.status.as_deref(), Some("running" | "failed")))
        {
            let visited = self
                .state
                .events
                .iter()
                .filter_map(|event| match &event.kind {
                    EventKind::PlannerWorkspaceSelected { planning: selected }
                        if planning.status.as_deref() == Some("running")
                            && selected.planning_id == planning.planning_id =>
                    {
                        selected.worktree.as_deref()
                    }
                    _ => None,
                });
            if planning
                .worktree
                .as_deref()
                .into_iter()
                .chain(visited)
                .any(|worktree| crate::path_identity::same_path(Path::new(worktree), path))
            {
                return true;
            }
        }
        // Feedback evidence is reserved even without a managed environment.
        // Unrelated jobs must not recycle an input before batch composition.
        if self.state.pending_feedback.iter().any(|pending| {
            self.state.executions.iter().any(|execution| {
                execution.id == pending.execution_id
                    && crate::path_identity::same_path(Path::new(&execution.worktree), path)
            })
        }) || self.state.nodes.iter().any(|(name, node)| {
            Some(name.as_str()) != owner
                && node.feedback_workspace.as_ref().is_some_and(|input| {
                    input.sources().any(|source| {
                        crate::path_identity::same_path(Path::new(&source.worktree), path)
                    })
                })
        }) {
            return true;
        }
        if self
            .state
            .config
            .as_ref()
            .and_then(|c| c.environment.as_ref())
            .is_none()
        {
            return false;
        }
        let best_effort = self
            .state
            .config
            .as_ref()
            .and_then(|c| c.environment.as_ref())
            .is_some_and(|policy| policy.best_effort);
        let shared_handoff = owner.is_some_and(|owner| {
            self.state
                .nodes
                .get(owner)
                .is_some_and(|node| node.shared_workspace)
                && self.terminal_workspace_for(owner).is_some_and(|terminal| {
                    crate::path_identity::same_path(Path::new(&terminal.worktree), path)
                })
        });
        if best_effort
            && !shared_handoff
            && self.state.graph.nodes.iter().any(|node| {
                Some(node.id.as_str()) != owner
                    && self.state.nodes[&node.id].status == "completed"
                    && !self
                        .state
                        .graph
                        .edges
                        .iter()
                        .any(|edge| !edge.feedback && edge.from == node.id)
                    && self.state.nodes[&node.id]
                        .result
                        .as_ref()
                        .is_some_and(|result| {
                            result.layout.as_deref().is_some_and(|layout| {
                                crate::path_identity::same_path(Path::new(layout), path)
                            })
                        })
            })
        {
            return true;
        }
        self.state.executions.iter().any(|e| {
            e.status == "failed"
                && Some(e.node.as_str()) != owner
                && crate::path_identity::same_path(Path::new(&e.worktree), path)
                && self
                    .state
                    .nodes
                    .get(&e.node)
                    .is_some_and(|n| n.status == "failed")
        })
    }

    pub(super) fn idle_workspace_path(&self) -> Option<PathBuf> {
        self.existing_workspace_paths()
            .into_iter()
            .find(|path| !self.allocation_workspace_reserved(path, None))
    }

    /// Git refs and commits are durable; a physical slot is still retained
    /// while it is needed by an active writer, feedback request, or recovery.
    /// Atomically parks stale slots under `.reclaim-*` so heavy tree deletion
    /// can run after releasing the runtime mutex.
    pub(super) fn plan_reclaim_workspace_slots(
        &self,
        completed: &Execution,
    ) -> Result<Option<SlotReclaimPlan>, String> {
        // Batch delivery/retry still owns completed and failed partial slots.
        if self.batch_workspaces() {
            return Ok(None);
        }
        // Fixed native layouts and failed partial views are result dependencies,
        // not expendable allocator caches. Do not reclaim them opportunistically.
        if self
            .state
            .config
            .as_ref()
            .and_then(|c| c.environment.as_ref())
            .is_some()
        {
            return Ok(None);
        }
        let root = self.run_workspace_root();
        let Ok(metadata) = fs::symlink_metadata(&root) else {
            return Ok(None);
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("Refusing linked Run workspace root".into());
        }
        let canonical_root = root.canonicalize().map_err(|error| error.to_string())?;
        let mut keep = BTreeSet::new();
        for execution in self
            .state
            .executions
            .iter()
            .filter(|execution| execution.status == "running")
            .chain(std::iter::once(completed))
        {
            if let Ok(path) = Path::new(&execution.worktree).canonicalize() {
                keep.insert(crate::path_identity::path_key(&path));
            }
        }
        // A borrowed slot is still live after its node finishes. A failed
        // Planner also retains its cwd for explicit retry, including the gap
        // between continuation preflight and publishing the next selection.
        if let Some(planning) = self
            .state
            .planning
            .as_ref()
            .filter(|planning| matches!(planning.status.as_deref(), Some("running" | "failed")))
        {
            let visited = self
                .state
                .events
                .iter()
                .filter_map(|event| match &event.kind {
                    EventKind::PlannerWorkspaceSelected { planning: selected }
                        if planning.status.as_deref() == Some("running")
                            && selected.planning_id == planning.planning_id =>
                    {
                        selected.worktree.as_deref()
                    }
                    _ => None,
                });
            // Running processes may still write in earlier switch targets;
            // retain all of them until the process tree drains and capture ends.
            for worktree in planning.worktree.as_deref().into_iter().chain(visited) {
                if let Ok(path) = Path::new(worktree).canonicalize() {
                    keep.insert(crate::path_identity::path_key(&path));
                }
            }
        }
        for pending in &self.state.pending_feedback {
            if let Some(execution) = self
                .state
                .executions
                .iter()
                .find(|execution| execution.id == pending.execution_id)
            {
                if let Ok(path) = Path::new(&execution.worktree).canonicalize() {
                    keep.insert(crate::path_identity::path_key(&path));
                }
            }
        }
        for node in self.state.nodes.values() {
            if let Some(input) = &node.feedback_workspace {
                for source in input.sources() {
                    if let Ok(path) = Path::new(&source.worktree).canonicalize() {
                        keep.insert(crate::path_identity::path_key(&path));
                    }
                }
            }
        }
        // A completed parent can still be the physical baseline for a new
        // slot when it contains files outside the recorded Git/environment scopes.
        for execution in self
            .state
            .executions
            .iter()
            .filter(|execution| execution.status == "completed")
        {
            if self.state.graph.edges.iter().any(|edge| {
                !edge.feedback
                    && edge.from == execution.node
                    && self
                        .state
                        .nodes
                        .get(&edge.to)
                        .is_some_and(|node| node.status != "completed")
            }) {
                if let Ok(path) = Path::new(&execution.worktree).canonicalize() {
                    keep.insert(crate::path_identity::path_key(&path));
                }
            }
        }
        let mut retired = Vec::new();
        for entry in fs::read_dir(&canonical_root).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
            {
                continue;
            }
            let path = entry.path();
            let file_name = entry.file_name();
            let name_lossy = file_name.to_string_lossy();
            if file_name == ".files"
                || file_name == ".pi-n-git"
                || file_name == ".pi-n-state"
                || name_lossy.starts_with("publication-")
                || name_lossy.starts_with(".reclaim-")
            {
                continue;
            }
            let Some(path) = crate::path_safety::real_child_path(&canonical_root, &path, false)?
            else {
                continue;
            };
            if !keep.contains(&crate::path_identity::path_key(&path)) {
                let parked = canonical_root.join(format!(".reclaim-{}", Uuid::new_v4()));
                match crate::path_identity::replace_file(&path, &parked) {
                    Ok(()) => retired.push((path, parked)),
                    Err(_) => retired.push((path.clone(), path)),
                }
            }
        }
        Ok(Some(SlotReclaimPlan {
            canonical_root,
            retired,
        }))
    }
}
