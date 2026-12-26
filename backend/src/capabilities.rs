//! Project commands from committed Run facts. Admission rechecks the same
//! predicates under the Run lock and validates live service and workspace state.
use crate::model::{PlannerProjection, RunActivityFacts, RunPhase, Snapshot, TurnIntent};
use serde::Serialize;
use std::path::Path;
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CapabilityReason {
    NoRun,
    NotDraft,
    NotApproved,
    Planning,
    Publishing,
    Running,
    Paused,
    NoRecovery,
    NoPublication,
    NoPlanner,
    WrongMode,
    PendingEdit,
    Stopped,
}

#[derive(Clone, Copy, Debug, Serialize, TS)]
pub(crate) struct RunAction {
    allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    reason: Option<CapabilityReason>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunCapabilities<'a> {
    run_id: &'a str,
    #[ts(type = "number")]
    version: i64,
    scheduling: bool,
    active: bool,
    live: bool,
    approve: RunAction,
    reject: RunAction,
    pause: RunAction,
    resume: RunAction,
    retry_publication: RunAction,
    continue_planner: RunAction,
    edit_graph: RunAction,
    add_manual_node: RunAction,
    edit_planner: RunAction,
}

type Block = (CapabilityReason, &'static str);

impl Snapshot {
    pub(crate) fn approvable_draft(&self) -> bool {
        self.awaiting_approval() && !self.graph.nodes.is_empty()
    }

    pub(crate) fn editable_draft(&self) -> bool {
        !self.approved
            && !self.run_id.is_empty()
            && (matches!(self.phase, RunPhase::Rejected | RunPhase::AwaitingApproval)
                || (self.phase == RunPhase::Completed && self.graph.nodes.is_empty()))
    }

    fn pause_conflict(&self, paused: bool) -> Option<Block> {
        use CapabilityReason::*;
        if self.phase.owns_publication() {
            return Some((Publishing, "Publication has its own lifecycle; wait for it to finish or retry failed publication"));
        }
        if self.result_writer_active() {
            return Some((Running, "Wait for the published result execution to finish"));
        }
        if !self.approved {
            return Some((NotApproved, "Approve the graph first"));
        }
        if !paused
            && !self.execution_stop_requests.is_empty()
            && self.executions.iter().any(|execution| {
                execution.status == "running"
                    && self.execution_stop_requests.contains(&execution.id)
            })
        {
            return Some((
                Running,
                "Wait for paused executions to stop before continuing",
            ));
        }
        None
    }

    pub(crate) fn pause_blocker(&self, paused: bool) -> Option<&'static str> {
        self.pause_conflict(paused).map(|(_, message)| message)
    }

    fn manual_node_conflict(&self) -> Option<Block> {
        use CapabilityReason::*;
        if self.run_id.is_empty() || self.plan_type.as_deref() == Some("serial") {
            return Some((WrongMode, "Manual nodes require an existing Graph run"));
        }
        if self.result_writer_active() {
            return Some((
                Running,
                "Wait for the published result to finish before adding a node",
            ));
        }
        if self.phase.owns_publication()
            || self.phase == RunPhase::Followup
            || self.mergers.iter().any(|merger| merger.status == "running")
            || self
                .nodes
                .values()
                .any(|node| node.pending_intent() == TurnIntent::Standalone)
        {
            return Some((
                Publishing,
                "Wait for publication or the active follow-up to finish before adding a node",
            ));
        }
        if !self.approved && !self.editable_draft() {
            return Some((
                NotDraft,
                "Only an unapproved graph draft can be edited in place",
            ));
        }
        None
    }

    pub(crate) fn manual_node_blocker(&self) -> Option<&'static str> {
        self.manual_node_conflict().map(|(_, message)| message)
    }

    /// Publication consumes sealed commits. Protect both source and the
    /// workspaces owning these heads, including path aliases. This check is
    /// evaluated only for retries or actual dispatch, never during replay.
    pub(crate) fn publication_blocker(
        &self,
        repository: &Path,
        heads: &[String],
    ) -> Option<String> {
        if self.result_writer_active()
            || self.path_is_running(repository)
            || self
                .mergers
                .iter()
                .any(|e| e.node == "merger" && e.status == "running")
        {
            return Some(repository.to_string_lossy().into_owned());
        }
        let live: Vec<_> = self
            .executions
            .iter()
            .chain(&self.mergers)
            .filter(|e| e.status == "running")
            .map(|e| Path::new(&e.worktree))
            .collect();
        if live.is_empty() {
            return None;
        }
        self.executions
            .iter()
            .find(|execution| {
                execution.status == "completed"
                    && execution
                        .after
                        .as_ref()
                        .is_some_and(|head| heads.contains(head))
                    && !self.superseded_execution_ids.contains(&execution.id)
                    && live.iter().any(|path| {
                        crate::path_identity::same_path(path, Path::new(&execution.worktree))
                    })
            })
            .map(|execution| execution.worktree.clone())
    }

    pub(crate) fn can_overlap_publication_retry(&self) -> bool {
        self.phase == RunPhase::PublicationFailed
            && !self.stop_requested
            && self.planner_workspaces()
            && self
                .batch_handoff
                .as_ref()
                .is_some_and(|handoff| handoff.recovery_execution_ids.is_empty())
            && self.publication.as_ref().is_some_and(|publication| {
                self.publication_blocker(Path::new(&publication.repository), &publication.heads)
                    .is_none()
            })
    }

    pub(crate) fn capabilities(
        &self,
        activity: RunActivityFacts,
        planner: &PlannerProjection<'_>,
        can_resume: bool,
        approval_sequence: Option<i64>,
    ) -> RunCapabilities<'_> {
        use CapabilityReason::*;
        let phase = self.phase;
        let graph = self.plan_type.as_deref() == Some("graph");
        let scheduling = graph
            && (phase == RunPhase::Running
                || (phase == RunPhase::Followup && self.planner_workspaces()));
        let publication = phase.owns_publication();
        let writers = activity.has_active_executions();
        let active = publication
            || scheduling
            || writers
            || (self.approved && self.nodes.values().any(|n| n.status == "dirty"));
        let serial_settled = self.plan_type.as_deref() == Some("serial")
            && phase == RunPhase::Running
            && !self.nodes.is_empty()
            && self
                .nodes
                .values()
                .all(|node| !matches!(node.status.as_str(), "running" | "dirty" | "waiting"));
        let live = activity.planner_running
            || writers
            || scheduling
            || activity.publishing
            || matches!(phase, RunPhase::Planning | RunPhase::LaunchingResult)
            || (phase == RunPhase::Running && !serial_settled);

        let action = |reason: Option<CapabilityReason>| {
            let reason = if self.run_id.is_empty() {
                Some(NoRun)
            } else {
                reason
            };
            RunAction {
                allowed: reason.is_none(),
                reason,
            }
        };
        let planning =
            (activity.planner_running || phase == RunPhase::Planning).then_some(Planning);
        let pending = self.pending_planner_edit().is_some().then_some(PendingEdit);
        let draft = planning.or(pending).or_else(|| {
            (!self.awaiting_approval() || approval_sequence.is_none() || self.config.is_none())
                .then_some(NotDraft)
        });
        let retry = if phase != RunPhase::PublicationFailed || self.publication.is_none() {
            Some(NoPublication)
        } else if writers && !self.can_overlap_publication_retry() {
            Some(if self.stop_requested {
                Stopped
            } else {
                Running
            })
        } else {
            None
        };
        let editable = planning
            .or(pending)
            .or((!graph).then_some(WrongMode))
            .or(publication.then_some(Publishing))
            .or(self.result_writer_active().then_some(Running));
        RunCapabilities {
            run_id: &self.run_id,
            version: self.event_cursor(),
            scheduling,
            active,
            live,
            approve: action(draft.or((!self.approvable_draft()).then_some(NotDraft))),
            reject: action(draft),
            pause: action(
                planning
                    .or(self.pause_conflict(true).map(|p| p.0))
                    .or(self.paused.then_some(Paused))
                    .or((!live && !active).then_some(Stopped)),
            ),
            resume: action(
                planning
                    .or(self.pause_conflict(false).map(|p| p.0))
                    .or((!self.paused && !can_resume).then_some(NoRecovery)),
            ),
            retry_publication: action(planning.or(retry)),
            continue_planner: action(
                planning
                    .or(pending)
                    .or(planner.continuation.is_err().then_some(NoPlanner)),
            ),
            edit_graph: action(
                editable
                    .or(active.then_some(Running))
                    .or((!self.approved && !self.editable_draft()).then_some(NotDraft)),
            ),
            add_manual_node: action(
                planning
                    .or(pending)
                    .or_else(|| self.manual_node_conflict().map(|p| p.0)),
            ),
            edit_planner: action(editable),
        }
    }
}

#[cfg(test)]
mod tests;
