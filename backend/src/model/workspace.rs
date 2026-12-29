//! Physical workspace facts shared by scheduling and user controls.
use super::{EventKind, Execution, Snapshot};
use crate::path_identity::same_path;
use std::path::Path;

/// The browser only sees recorded conflicts. Admission must additionally
/// prove physical independence (including symlinks, mounts and deleted slots).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkspaceCheck {
    Recorded,
    Physical,
}

impl WorkspaceCheck {
    pub(crate) fn same(self, left: &Path, right: &Path) -> bool {
        match self {
            Self::Recorded => left == right,
            Self::Physical => same_path(left, right),
        }
    }
}

impl Snapshot {
    /// An execution and its composition Merger share one node slot. The
    /// publication Merger has no node; task IDs themselves are always literal.
    pub(crate) fn live_graph_writers(&self) -> impl Iterator<Item = (Option<&str>, &Execution)> {
        let nodes = self.executions.iter().filter(|e| e.status == "running")
            .map(|e| (Some(e.node.as_str()), e));
        let mergers = self.mode.compile_view().mergers.iter().filter(|e| e.status == "running")
            .map(|e| (e.merger_node(), e));
        nodes.chain(mergers)
    }

    pub(crate) fn occupied_nodes(&self) -> std::collections::BTreeSet<&str> {
        self.live_graph_writers().filter_map(|(node, _)| node).collect()
    }

    pub(crate) fn workspace_owner(&self, target: &Execution) -> Option<&Execution> {
        // Superseding a node's conversation does not hand its physical slot
        // back to an older execution. Ownership changes only when a later
        // execution actually takes that slot, even if it too was superseded.
        self.executions.iter().rev().find(|execution| {
            same_path(Path::new(&target.worktree), Path::new(&execution.worktree))
        })
    }

    pub(crate) fn path_is_running(&self, path: &Path) -> bool {
        self.mode.compile_view().published.execution.as_ref().is_some_and(|e| {
            e.status == "running"
                && e.input
                    .layout
                    .as_deref()
                    .is_some_and(|layout| same_path(Path::new(layout), path))
        }) || self
            .executions
            .iter()
            .chain(&self.mode.compile_view().mergers)
            .any(|execution| {
                execution.status == "running" && same_path(Path::new(&execution.worktree), path)
            })
    }

    /// The UI, retry command and dispatcher all check the same pinned receipt.
    /// A source writer or unprepared slot can never be resumed beside it.
    pub(crate) fn retry_during_publication(&self, previous: &Execution) -> bool {
        self.retry_beside_publication(previous, WorkspaceCheck::Physical)
    }

    pub(crate) fn retry_beside_publication(&self, previous: &Execution, check: WorkspaceCheck) -> bool {
        let (Some(publication), Some(handoff)) = (&self.mode.compile_view().publication, &self.mode.compile_view().batch_handoff) else {
            return false;
        };
        self.phase.publishing()
            && !self.stop_requested
            && !self.paused
            && (self.is_compile() || self.mode.compile_view().isolated_workspaces == Some(true))
            && !check.same(
                Path::new(&previous.worktree),
                Path::new(&publication.repository),
            )
            && self.retry_clear_of(
                check,
                previous,
                &publication.heads,
                &handoff.recovery_execution_ids,
            )
    }

    pub(crate) fn prepared_retry_clear_of(
        &self,
        previous: &Execution,
        heads: &[String],
        recovery_ids: &[String],
    ) -> bool {
        self.retry_clear_of(WorkspaceCheck::Physical, previous, heads, recovery_ids)
    }

    fn retry_clear_of(
        &self, check: WorkspaceCheck, previous: &Execution, heads: &[String], recovery_ids: &[String],
    ) -> bool {
        let node = &self.nodes[&previous.node];
        if previous.status != "failed"
            || node.turn.replaces_history()
            || node.feedback_workspace.is_some()
            || !self.events.iter().rev().any(|event| {
                matches!(&event.kind, EventKind::Prepared { execution_id, .. } if execution_id == &previous.id)
            })
        {
            return false;
        }

        // A failed follow-up can retain its own earlier result. Its inputs
        // must not depend on the conflict resolution underway in source.
        if node
            .head
            .as_ref()
            .is_some_and(|head| !self.is_compile() || heads.contains(head))
            || node
                .feedback_inputs
                .values()
                .any(|head| heads.contains(head))
            || (!self.is_standalone(previous)
                && self.mode.compile_view().graph.edges.iter().any(|edge| {
                    !edge.feedback
                        && edge.to == previous.node
                        && self.nodes[&edge.from]
                            .head
                            .as_ref()
                            .is_some_and(|head| heads.contains(head))
                }))
        {
            return false;
        }

        let path = Path::new(&previous.worktree);
        !previous.worktree.is_empty()
            && (check == WorkspaceCheck::Recorded || (path.is_dir() && !self.path_is_running(path)))
            && !self.executions.iter().chain(&self.mode.compile_view().mergers).any(|e| {
                e.status == "running" && check.same(Path::new(&e.worktree), path)
            })
            && self.executions.iter().rev()
                .find(|e| check.same(Path::new(&e.worktree), path))
                .is_some_and(|owner| owner.id == previous.id)
            && !self.executions.iter().any(|execution| {
                (recovery_ids.contains(&execution.id)
                    || execution
                        .after
                        .as_ref()
                        .is_some_and(|head| heads.contains(head)))
                    && check.same(Path::new(&execution.worktree), path)
            })
    }
}
