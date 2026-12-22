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
    pub feedback_undelivered: bool,
    pub materialize_source: bool,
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
    pub resume: Option<&'a Execution>,
    pub fallback_anchor: Option<&'a Execution>,
    pub repaired_merger: Option<&'a Execution>,
    pub continued_attempt: Option<usize>,
    pub feedback_rebase: bool,
    pub input_mode: InputPlan,
    pub source: InputSource,
    pub recover_input: bool,
    pub edit_seal: Option<[u8; 20]>,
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
    Terminal(&'a Execution),
    Dependencies,
}

pub(super) struct Workspace<'a> {
    pub input: WorkspaceInput<'a>,
    pub feedback: Option<FeedbackWorkspace>,
    pub plan: WorkspacePlan<Execution>,
    pub copy_from: Option<String>,
    pub materialize: bool,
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
        let mut parent_heads = request
            .parents
            .iter()
            .map(|parent| {
                self.state.nodes[parent]
                    .head
                    .clone()
                    .ok_or("Ready node has no completed parent head")
            })
            .collect::<Result<Vec<_>, _>>()?;
        if batch_workspaces {
            // Feedback is a file input, not a forward edge or a transfer of
            // the sender's writable directory. Shared inputs are in source.
            for head in state.feedback_inputs.values() {
                if !parent_heads.contains(head) {
                    parent_heads.push(head.clone());
                }
            }
            parent_heads
                .retain(|head| self.state.needs_writeback(head));
        }
        if request.target == DispatchTarget::SharedSource
            && !parent_heads.is_empty()
            && self.state.planner_workspaces()
        {
            return Err(
                "Cannot start a shared consumer before its private inputs are published".into(),
            );
        }
        let recovery = self.select_recovery(&request)?;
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
        let (events, feedback_delivery_id) =
            input.start_events(state, &execution, matches!(session, Session::New));
        let (resume_execution_id, session_fork) = match session {
            Session::New => (None, None),
            Session::Existing(id) => (Some(id), None),
            Session::Fork(source) => (None, Some(*source)),
        };
        let job = Job {
            checkout_ticket: None,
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
            edit_seal: recovery.edit_seal,
            feedback_source: state.pending_intent() == TurnIntent::Graph
                && self
                    .state
                    .graph
                    .edges
                    .iter()
                    .any(|edge| edge.feedback && edge.from == node.id),
            feedback_delivery_id,
            materialize_source: workspace.materialize,
            source_direct,
            expected_source_head: workspace.source_head,
            environment_input: environment.selected,
            environment_sources: environment.sources,
            environment_previous: environment.previous,
            previous_environment_launch: environment.previous_launch,
            preserve_failed_environment: environment.preserve_failed,
            continuation: input.mode == InputPlan::Continue,
            initial_recovery: input.mode == InputPlan::RecoverInitial,
        };
        Ok(Admission::Ready {
            events,
            job: Box::new(job),
        })
    }
}
