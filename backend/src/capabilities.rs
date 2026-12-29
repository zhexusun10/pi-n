//! Project commands from committed Run facts. Admission rechecks the same
//! predicates under the Run lock and validates live service and workspace state.
use crate::model::{PlannerProjection, RunActivityFacts, RunPhase, Snapshot, TurnIntent, WorkspaceCheck};
use serde::Serialize;
use std::path::Path;
use ts_rs::TS;

crate::model::wire_enum! {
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
}

#[derive(Clone, Copy, Debug, Serialize, TS)]
pub(crate) struct RunAction {
    pub(crate) allowed: bool,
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
    pub(crate) active: bool,
    live: bool,
    pub(crate) approve: RunAction,
    pub(crate) reject: RunAction,
    pub(crate) pause: RunAction,
    pub(crate) resume: RunAction,
    pub(crate) retry_publication: RunAction,
    pub(crate) continue_planner: RunAction,
    pub(crate) edit_graph: RunAction,
    pub(crate) add_manual_node: RunAction,
    pub(crate) edit_planner: RunAction,
}

/// Construct all browser and locked-command choices from a single
/// immutable observation. Do not cache this across a lock release.
pub(crate) struct RunProjection<'a> {
    pub activity: RunActivityFacts,
    pub approval_sequence: Option<i64>,
    pub can_resume: bool,
    pub resumable: std::collections::BTreeSet<String>,
    pub capabilities: RunCapabilities<'a>,
}

type Block = (CapabilityReason, &'static str);

impl Snapshot {
    pub(crate) fn approvable_draft(&self) -> bool {
        self.draft_blocker(self.activity_facts(), self.approval_sequence()).is_none()
            && self.compiled_proposal()
    }

    fn compiled_proposal(&self) -> bool {
        !self.mode.compile_view().graph.nodes.is_empty() && self.mode.compile_view().plan.is_some()
    }

    fn draft_blocker(&self, activity: RunActivityFacts, proposal: Option<i64>) -> Option<CapabilityReason> {
        use CapabilityReason::*;
        if !self.has_version() {
            Some(NoRun)
        } else if self.is_direct() {
            Some(WrongMode)
        } else if activity.planner_running {
            Some(Planning)
        } else if self.pending_planner_edit().is_some() {
            Some(PendingEdit)
        } else if self.mode.compile_view().config.is_none() || proposal.is_none() {
            Some(NotDraft)
        } else {
            None
        }
    }

    pub(crate) fn editable_draft(&self) -> bool {
        matches!(self.entry, crate::model::RunEntry::Compile { approved: false })
            && self.has_version()
            && (matches!(self.phase, RunPhase::Rejected | RunPhase::AwaitingApproval)
                || (self.phase == RunPhase::Completed && self.mode.compile_view().graph.nodes.is_empty()))
    }

    fn pause_conflict(&self, paused: bool) -> Option<Block> {
        use CapabilityReason::*;
        if self.phase.owns_publication() {
            return Some((Publishing, "Publication has its own lifecycle; wait for it to finish or retry failed publication"));
        }
        if self.result_writer_active() {
            return Some((Running, "Wait for the published result execution to finish"));
        }
        if !self.execution_admitted() {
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
        if !self.has_version() || self.plan_type() != Some("graph") {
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
            || self.mode.compile_view().mergers.iter().any(|merger| merger.status == "running")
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
        if !self.approved() && !self.editable_draft() {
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
        self.publication_conflict(repository, heads, WorkspaceCheck::Physical)
    }

    fn publication_conflict(
        &self, repository: &Path, heads: &[String], check: WorkspaceCheck,
    ) -> Option<String> {
        if self.result_writer_active()
            || self.executions.iter().chain(&self.mode.compile_view().mergers).any(|e| {
                e.status == "running" && check.same(Path::new(&e.worktree), repository)
            })
            || self
                .mode.compile_view().mergers
                .iter()
                .any(|e| e.is_publication_merger() && e.status == "running")
        {
            return Some(repository.to_string_lossy().into_owned());
        }
        let live: Vec<_> = self
            .executions
            .iter()
            .chain(&self.mode.compile_view().mergers)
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
                        check.same(path, Path::new(&execution.worktree))
                    })
            })
            .map(|execution| execution.worktree.clone())
    }

    pub(crate) fn can_overlap_publication_retry(&self) -> bool {
        self.overlap_allowed(WorkspaceCheck::Physical)
    }

    fn overlap_allowed(&self, check: WorkspaceCheck) -> bool {
        self.phase == RunPhase::PublicationFailed
            && !self.stop_requested
            && self.is_compile()
            && self
                .mode.compile_view().batch_handoff
                .as_ref()
                .is_some_and(|handoff| handoff.recovery_execution_ids.is_empty())
            && self.mode.compile_view().publication.as_ref().is_some_and(|publication| {
                self.publication_conflict(Path::new(&publication.repository), &publication.heads, check)
                    .is_none()
            })
    }

    pub(crate) fn run_projection(&self) -> RunProjection<'_> {
        let activity = self.activity_facts();
        let approval_sequence = self.approval_sequence();
        let (can_resume, resumable) = self.recovery_hints_for(activity);
        let capabilities = self.capabilities(activity, can_resume, approval_sequence);
        RunProjection { activity, approval_sequence, can_resume, resumable, capabilities }
    }

    fn capabilities(
        &self, activity: RunActivityFacts, can_resume: bool, approval_sequence: Option<i64>,
    ) -> RunCapabilities<'_> {
        use CapabilityReason::*;
        let phase = self.phase;
        let graph = self.plan_type() == Some("graph");
        let planner: Option<PlannerProjection<'_>> = graph.then(|| self.planner_projection());
        let scheduling = self.graph_scheduling();
        let publication = phase.owns_publication();
        let writers = activity.has_active_executions();
        let active = self.topology_active(activity);
        let live = self.turn_live(activity);

        let action = |reason: Option<CapabilityReason>| {
            let reason = if !self.has_version() {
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
        let pending = (graph && self.pending_planner_edit().is_some()).then_some(PendingEdit);
        let draft = self.draft_blocker(activity, approval_sequence);
        let retry = if phase != RunPhase::PublicationFailed || self.mode.compile_view().publication.is_none() {
            Some(NoPublication)
        } else if writers && !self.overlap_allowed(WorkspaceCheck::Recorded) {
            Some(if self.stop_requested {
                Stopped
            } else {
                Running
            })
        } else {
            None
        };
        // A new Planner cut can retire an unsent replacement. Other writers
        // must still wait until its reserved planning attempt is resolved.
        let editable = planning
            .or((!graph).then_some(WrongMode))
            .or(publication.then_some(Publishing))
            .or(self.result_writer_active().then_some(Running));
        RunCapabilities {
            run_id: &self.run_id,
            version: self.event_cursor(),
            scheduling,
            active,
            live,
            approve: action(draft.or((!self.compiled_proposal()).then_some(NotDraft))),
            reject: action(draft),
            pause: action(
                planning
                    .or(self.pause_conflict(true).map(|p| p.0))
                    .or(self.paused.then_some(Paused))
                    .or((!live && !active).then_some(Stopped)),
            ),
            resume: action(
                planning.or(pending)
                    .or(self.pause_conflict(false).map(|p| p.0))
                    .or((!self.paused && !can_resume).then_some(NoRecovery)),
            ),
            retry_publication: action(planning.or(pending).or(retry)),
            continue_planner: action(
                planning
                    .or((!graph).then_some(WrongMode))
                    .or(pending)
                    .or(planner.is_some_and(|p| p.continuation.is_err()).then_some(NoPlanner)),
            ),
            edit_graph: action(
                editable
                    .or(pending)
                    .or(active.then_some(Running))
                    .or((!self.approved() && !self.editable_draft()).then_some(NotDraft)),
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
