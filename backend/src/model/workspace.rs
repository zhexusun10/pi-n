//! Physical workspace facts shared by scheduling and user controls.
use super::{EventKind, Execution, Snapshot};
use crate::path_identity::same_path;
use std::path::Path;

impl Snapshot {
    pub(crate) fn workspace_owner(&self, target: &Execution) -> Option<&Execution> {
        // Superseding a node's conversation does not hand its physical slot
        // back to an older execution. Ownership changes only when a later
        // execution actually takes that slot, even if it too was superseded.
        self.executions.iter().rev().find(|execution| {
            same_path(Path::new(&target.worktree), Path::new(&execution.worktree))
        })
    }

    pub(crate) fn path_is_running(&self, path: &Path) -> bool {
        self.result_execution.as_ref().is_some_and(|e| {
            e.status == "running"
                && e.input
                    .layout
                    .as_deref()
                    .is_some_and(|layout| same_path(Path::new(layout), path))
        }) || self
            .executions
            .iter()
            .chain(&self.mergers)
            .any(|execution| {
                execution.status == "running" && same_path(Path::new(&execution.worktree), path)
            })
    }

    /// The UI, retry command and dispatcher all check the same pinned receipt.
    /// A source writer or unprepared slot can never be resumed beside it.
    pub(crate) fn retry_during_publication(&self, previous: &Execution) -> bool {
        let (Some(publication), Some(handoff)) = (&self.publication, &self.batch_handoff) else {
            return false;
        };
        self.phase.publishing()
            && !self.stop_requested
            && !self.paused
            && (self.planner_workspaces() || self.isolated_workspaces == Some(true))
            && !same_path(
                Path::new(&previous.worktree),
                Path::new(&publication.repository),
            )
            && self.prepared_retry_clear_of(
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
        let node = &self.nodes[&previous.node];
        if previous.status != "failed"
            || node.edit_execution_id.is_some()
            || node.feedback_workspace.is_some()
            || node.feedback_continuation.as_ref().is_some_and(|input| !input.dispatched)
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
            .is_some_and(|head| !self.planner_workspaces() || heads.contains(head))
            || node
                .feedback_inputs
                .values()
                .any(|head| heads.contains(head))
            || (!self.is_standalone(previous)
                && self.graph.edges.iter().any(|edge| {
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
        path.is_dir()
            && !self.path_is_running(path)
            && self
                .workspace_owner(previous)
                .is_some_and(|owner| owner.id == previous.id)
            && !self.executions.iter().any(|execution| {
                (recovery_ids.contains(&execution.id)
                    || execution
                        .after
                        .as_ref()
                        .is_some_and(|head| heads.contains(head)))
                    && same_path(Path::new(&execution.worktree), path)
            })
    }
}
