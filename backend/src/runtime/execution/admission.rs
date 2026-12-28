//! Admission builds an owned job and its exact event batch together. Nothing
//! here mutates the event projection; the caller commits each ready prefix
//! before choosing a workspace for the next sibling.
use super::*;
use super::super::{first_turn::LaunchDenied, plan::ExecutionPlan};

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
    pub plan: WorkspacePlan,
    pub copy_from: Option<String>,
    pub source_head: String,
}

impl Runtime {
    pub(super) fn plan_admission(&self, request: Request<'_>) -> Result<Admission, String> {
        let node = request.node;
        let state = &self.state.nodes[&node.id];
        let parent_heads =
            batch::admission_heads(&self.state, &request.parents, &node.id, request.target)?;
        let recovery = self.select_recovery(&request)?;
        let launch = match self.launch_requirement(&node.id, recovery.late_receipt) {
            Ok(requirement) => requirement,
            Err(LaunchDenied::Run(error)) => return Err(error.into()),
            Err(LaunchDenied::Node(error)) => return Ok(Admission::Blocked(error.into())),
        };
        let Some((location, workspace)) = self.assign_workspace(&request, &recovery)? else {
            return Ok(Admission::Busy);
        };
        let (execution, session, config) =
            self.bind_execution(&request, &recovery, location, &workspace);
        let input = self.bind_node_input(node, recovery.input)?;
        #[cfg(not(feature = "fixture"))]
        if launch == super::super::plan::LaunchRequirement::Saved {
            if let Err(error) = self.validate_saved_input(&execution, &input.task, input.images.as_deref()) {
                return Ok(Admission::Blocked(error.into()));
            }
        }
        let source_direct = matches!(workspace.plan, WorkspacePlan::Source(_));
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
        let job = Job {
            checkout_ticket: None,
            plan: ExecutionPlan {
                session, input: dispatch, workspace: workspace.plan, environment, launch,
            },
            execution,
            run_id: self.state.run_id.clone(),
            parent_heads,
            require_parent_heads: !source_direct
                && (!state.feedback_inputs.is_empty() || self.has_private_input(&request.parents)),
            config,
            task: input.task,
            literal_slash: input.literal_slash,
            images: input.images,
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
            expected_source_head: workspace.source_head,
        };
        Ok(Admission::Ready {
            events,
            job: Box::new(job),
        })
    }
}
