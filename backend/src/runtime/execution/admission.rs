//! Admission builds an owned job and its exact event batch together. Nothing
//! here mutates the event projection; the caller commits each ready prefix
//! before choosing a workspace for the next sibling.
use super::*;
use crate::environment::CompositeResult;

pub(super) struct Request<'a> {
    pub node: &'a Node,
    pub config: &'a Config,
    pub target: DispatchTarget,
    pub budget: Option<&'a disk::Budget>,
    pub repository: &'a Path,
    pub parents: Vec<String>,
    pub pipelined: bool,
}

pub(super) enum Admission {
    Busy,
    Blocked(ExecutionFailure),
    Ready {
        events: Vec<EventKind>,
        job: Box<Job>,
    },
}

pub(super) struct Recovery<'a> {
    pub late_receipt: Option<&'a Execution>,
    pub resume: Option<&'a Execution>,
    pub fallback_anchor: Option<&'a Execution>,
    pub repaired_merger: Option<&'a Execution>,
    pub continued_attempt: Option<usize>,
    pub feedback_rebase: bool,
    pub input_mode: InputPlan,
    pub source: InputSource,
    pub recover_input: bool,
    pub writer_seal: Option<[u8; 20]>,
}

impl<'a> Recovery<'a> {
    // Feedback retains the conversation, never the invalidated physical tree.
    pub fn workspace_resume(&self) -> Option<&'a Execution> {
        self.resume.filter(|_| !self.feedback_rebase)
    }
}

pub(super) struct Location {
    pub worktree: String,
    pub before: String,
    pub lineage: Vec<String>,
}

/// File and environment provenance, independent of the Pi conversation.
/// A released checkout contributes neither its layout nor its before snapshot.
#[derive(Clone, Copy)]
pub(super) enum WorkspaceInput<'a> {
    CurrentSource,
    Previous(&'a Execution),
    Dependencies,
}

pub(super) struct Workspace<'a> {
    pub input: WorkspaceInput<'a>,
    pub feedback: Option<FeedbackWorkspace>,
    pub plan: WorkspacePlan<Execution>,
    pub copy_from: Option<String>,
    pub source_head: String,
}

pub(super) struct Environment {
    pub selected: Option<CompositeResult>,
    pub sources: Vec<CompositeResult>,
    pub previous: Option<CompositeResult>,
    pub previous_launch: Option<String>,
    pub preserve_failed: bool,
}

pub(super) type Session = super::super::plan::SessionPlan<String, Box<Execution>>;

impl Runtime {
    pub(super) fn plan_admission(&self, request: Request<'_>) -> Result<Admission, String> {
        let node = request.node;
        let state = &self.state.nodes[&node.id];
        let batch_workspaces = request.target != DispatchTarget::Serial;
        let parent_heads =
            batch::admission_heads(&self.state, &request.parents, &node.id, request.target)?;
        let recovery = self.select_recovery(&request)?;
        let requires_first_turn = self.requires_first_turn(recovery.late_receipt)?;
        let Some((location, workspace)) = self.assign_workspace(&request, &recovery)? else {
            return Ok(Admission::Busy);
        };
        let (execution, session, config) =
            self.bind_execution(&request, &recovery, location, &workspace);
        let input = self.bind_node_input(
            node,
            recovery.input_mode,
            recovery.source,
            recovery.recover_input,
        )?;
        let source_direct = matches!(workspace.plan, WorkspacePlan::Source);
        let store = if source_direct {
            None
        } else {
            self.environments()?
        };
        let environment = match self.select_environment(&request, &execution, &workspace, store) {
            Ok(choice) => choice,
            Err(error) => return Ok(Admission::Blocked(error)),
        };
        let (mut events, dispatch) = input.start_events(self, &execution, &session)?;
        if let Some(owner) = recovery.late_receipt {
            events.insert(0, EventKind::NodeInputDelivered { execution_id: owner.id.clone() });
        }
        let (resume_execution_id, session_fork) = match session {
            Session::New => (None, None),
            Session::Existing(id) => (Some(id), None),
            Session::Fork(source) => (None, Some(*source)),
        };
        let job = Job {
            checkout_ticket: None,
            requires_first_turn,
            execution,
            batch_workspaces,
            agent_kind: if batch_workspaces {
                engine::AgentKind::Node
            } else {
                engine::AgentKind::Serial
            },
            run_id: self.state.run_id.clone(),
            parent_heads,
            require_parent_heads: !source_direct
                && (!state.feedback_inputs.is_empty() || self.has_private_input(&request.parents)),
            config,
            dispatch,
            task: input.task,
            literal_slash: input.literal_slash,
            images: input.images,
            resume_execution_id,
            session_fork,
            feedback_repair_retry: workspace.feedback.as_ref().is_some_and(|input| {
                input.additional_sources.is_empty()
                    && self.state.executions.iter().any(|previous| {
                        previous.node == node.id
                            && previous.status == "failed"
                            && Self::same_workspace_path(
                                Path::new(&previous.worktree),
                                Path::new(&input.worktree),
                            )
                    })
            }),
            feedback_workspace: workspace.feedback,
            inherit_workspace: matches!(workspace.plan, WorkspacePlan::Inherit),
            preserved_workspace: match workspace.plan {
                WorkspacePlan::Retain(previous) => Some(previous),
                _ => None,
            },
            copy_from_workspace: workspace.copy_from,
            // A preflight-only replacement still needs its dependency heads.
            history_edit: state.edit_execution_id.is_some()
                && !matches!(workspace.input, WorkspaceInput::Dependencies),
            writer_seal: recovery.writer_seal,
            feedback_source: state.pending_intent() == TurnIntent::Graph
                && self
                    .state
                    .graph
                    .edges
                    .iter()
                    .any(|edge| edge.feedback && edge.from == node.id),
            source_direct,
            expected_source_head: workspace.source_head,
            environment_input: environment.selected,
            environment_sources: environment.sources,
            environment_previous: environment.previous,
            previous_environment_launch: environment.previous_launch,
            preserve_failed_environment: environment.preserve_failed,
            initial_recovery: input.mode == InputPlan::RecoverInitial,
        };
        Ok(Admission::Ready {
            events,
            job: Box::new(job),
        })
    }
}
