//! Admission builds an owned job and its exact event batch together. Nothing
//! here mutates the event projection; the caller commits each ready prefix
//! before choosing a workspace for the next sibling.
use super::*;
use super::super::{first_turn::LaunchDenied, plan::ExecutionPlan};

pub(super) struct Request<'a> {
    pub node: &'a Node,
    pub config: &'a ExecutionConfig,
    pub isolated_workspaces_enabled: Option<bool>,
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
        let (location, workspace) = match request.target {
            DispatchTarget::Direct => self.direct_workspace(&request)?,
            DispatchTarget::SharedSource | DispatchTarget::Private => {
                let Some(assigned) = self.assign_dag_workspace(&request, &recovery)? else {
                    return Ok(Admission::Busy);
                };
                assigned
            }
        };
        let (execution, session, config) =
            self.bind_execution(&request, &recovery, location);
        let input = self.bind_node_input(node, recovery.input)?;
        #[cfg(not(feature = "fixture"))]
        if launch == super::super::plan::LaunchRequirement::Saved {
            if let Err(error) = self.validate_saved_input(&execution, &input.task, input.images.as_deref()) {
                return Ok(Admission::Blocked(error.into()));
            }
        }
        let source_direct = matches!(workspace.plan, WorkspacePlan::Source(_));
        let environment = if source_direct {
            EnvironmentPlan {
                selected: None,
                sources: Vec::new(),
                previous: None,
                previous_launch: None,
                preserve_failed: false,
            }
        } else {
            let store = self.environments()?;
            match self.select_environment(&request, &execution, &workspace, store) {
                Ok(choice) => choice,
                Err(error) => return Ok(Admission::Blocked(error)),
            }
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
            isolated_workspaces_enabled: request.isolated_workspaces_enabled,
            task: input.task,
            literal_slash: input.literal_slash,
            images: input.images,
            // DAG feedback travels as sealed parent heads. A source job
            // never inherits a reviewer's mutable checkout.
            feedback_repair_retry: false,
            feedback_workspace: None,
            copy_from_workspace: workspace.copy_from,
            // A preflight-only replacement still needs its dependency heads.
            history_edit: state.turn.edit_execution_id().is_some()
                && !matches!(workspace.input, WorkspaceInput::Dependencies),
            writer_seal: recovery.writer_seal,
            feedback_source: request.target != DispatchTarget::Direct
                && state.pending_intent() == TurnIntent::Scheduled
                && self.dag_feedback_edge(&node.id).is_some(),
            expected_source_head: workspace.source_head,
        };
        Ok(Admission::Ready {
            events,
            job: Box::new(job),
        })
    }
}
