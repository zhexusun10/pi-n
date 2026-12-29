//! Runtime planning operations.
use super::*;
use crate::compiler::{CompiledGraph, RevisionDelta};

pub(crate) struct GraphChange {
    pub event: EventKind,
    pub compiled: Arc<CompiledGraph>,
}

mod manual;
mod revision;
mod target;
pub(crate) use target::{PlannerIntent, PlannerTargetError, PlannerTurnKind};
pub(crate) use revision::{RevisionGate, RevisionPlan, RevisionPolicy};

impl Runtime {
    /// The first durable attempt selects a new Run. A retry is another
    /// attempt on the same Run and must leave workspace selection alone.
    pub(crate) fn start_planning(
        &mut self,
        goal: String,
        config: Config,
        planning: PlanningSummary,
        select_run: bool,
        receipt: Option<&crate::store::CommandReceipt>,
        after_commit: Option<Box<dyn FnOnce() + '_>>,
    ) -> Result<(), String> {
        if planning.run_id.as_deref() != Some(&self.state.run_id) {
            return Err("Planning attempt belongs to another Run".into());
        }
        let start = EventKind::PlanningStarted {
            goal,
            config,
            plan_type: planning.plan_type.clone(),
            planning,
        };
        self.commit_batch_with_options(vec![start], None, crate::store::CommitOptions {
            select_run, receipt, after_commit, ..Default::default()
        })
    }

    pub fn approve(&mut self) -> Result<(), String> {
        let events = self.approval_events()?;
        self.emit_outputs(events)
    }

    pub(crate) fn approval_events(&self) -> Result<Vec<EventKind>, String> {
        if !self.state.approvable_draft() {
            return Err("Only a compiled, unapproved graph can be approved".into());
        }
        let config = self.state.mode.compile_view().config.as_ref().ok_or("No graph")?;
        let repository = resolve_repository(&self.root, config)?;
        workspace::validate_compile_workspace(&repository)?;
        let mut events = Vec::new();
        if self.state.mode.compile_view().environment_policy.as_deref() == Some("automatic-pending") {
            events.push(EventKind::EnvironmentPolicyResolved {
                environment: None,
                reason: "Native environments are selected at dispatch".into(),
            });
        }
        workspace::validate_binding(&repository)?;
        // Neither automatic policy selection nor approval can stand alone if
        // the second event or its receipt fails to persist.
        events.push(EventKind::Approved { base: String::new() });
        Ok(events)
    }

    fn normalize_revision_workspaces(&self, graph: &mut Graph) {
        let enabled = self.state.mode.compile_view().config.as_ref().is_some_and(|c| c.isolated_workspaces_enabled);
        graph.normalize_workspaces(enabled);
    }

    pub fn edit_draft_graph(&mut self, graph: Graph, config: Config) -> Result<(), String> {
        let change = self.draft_event(graph, config)?;
        self.commit_graph_change(change, None)
    }

    pub(crate) fn commit_graph_change(
        &mut self,
        change: GraphChange,
        receipt: Option<&crate::store::CommandReceipt>,
    ) -> Result<(), String> {
        self.commit_batch_with_options(vec![change.event], None, crate::store::CommitOptions {
            compiled: Some(change.compiled),
            receipt,
            ..Default::default()
        })
    }

    pub(crate) fn draft_event(&self, graph: Graph, config: Config) -> Result<GraphChange, String> {
        self.draft_change(graph, config, None)
    }

    fn draft_change(
        &self,
        mut graph: Graph,
        mut config: Config,
        prepared: Option<Arc<CompiledGraph>>,
    ) -> Result<GraphChange, String> {
        self.normalize_revision_workspaces(&mut graph);
        if !self.state.editable_draft() {
            return Err("Only an unapproved graph draft can be edited in place".into());
        }
        let previous = self.state.mode.compile_view().config.as_ref().ok_or("Missing config")?;
        config.feedback_enabled = previous.feedback_enabled;
        config.post_task_review = previous.post_task_review;
        config.isolated_workspaces_enabled = previous.isolated_workspaces_enabled;
        Self::validate_feedback_additions(
            &graph,
            Some(&self.state.mode.compile_view().graph),
            config.feedback_enabled,
        )?;
        if config.repository != previous.repository
            && !crate::path_identity::same_repository_binding(
                &config.repository,
                &previous.repository,
            )
        {
            return Err("Cannot move a draft to another repository".into());
        }
        // Keep the persisted binding spelling when an equivalent alias is used.
        config.repository.clone_from(&previous.repository);
        if self.state.mode.compile_view().environment_policy.is_some() {
            if config.environment.is_some() && config.environment != previous.environment {
                return Err("Environment policy is Runtime-owned; draft edits cannot select or override an environment".into());
            }
            config.environment = previous.environment.clone();
        }
        if config.environment != previous.environment && self.state.mode.compile_view().environment_baseline.is_some() {
            return Err(
                "Environment domain is already initialized for this workspace execution".into(),
            );
        }
        let repository = resolve_repository(&self.root, &config)?;
        workspace::validate_compile_workspace(&repository)?;
        let compiled = match prepared {
            Some(prepared) if prepared.graph() == &graph => prepared,
            Some(_) => return Err("Workspace settings changed during draft preparation".into()),
            None => CompiledGraph::for_revision(&graph, Some(self.state.compiled_handle()))
                .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?,
        };
        #[cfg(feature = "fixture")]
        if !known_engine(&config.engine) {
            return Err("Unknown test actuator".into());
        }
        config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
        // max_parallel = 0 uses DEFAULT_MAX_PARALLEL; positive values are capped at MAX_GRAPH_NODE_WORKERS.
        config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
        #[cfg(not(feature = "fixture"))]
        if self.state.mode.compile_view().isolated_workspaces.is_none() {
            crate::native::require_graph_execution()?;
        }
        let invalidated = Some(self.draft_revision_invalidations(&compiled)?);
        Ok(GraphChange {
            event: EventKind::DraftEdited { graph, config, invalidated },
            compiled,
        })
    }

    /// Replace only an unstarted node's task, without resetting the Run or its state.
    pub fn update_unstarted_node_task(
        &mut self,
        node: &str,
        old_task: &str,
        task: &str,
    ) -> Result<(), String> {
        let events = self.node_task_events(node, old_task, task)?;
        self.emit_outputs(events)
    }

    pub(crate) fn node_task_events(
        &self,
        node: &str,
        old_task: &str,
        task: &str,
    ) -> Result<Vec<EventKind>, String> {
        if self.state.run_id.is_empty() || self.is_serial() {
            return Err("Node task edits require an existing Graph run".into());
        }
        let current = self
            .state
            .mode.compile_view().graph
            .nodes
            .iter()
            .find(|item| item.id == node)
            .ok_or("Node no longer exists")?;
        if current.task != old_task {
            return Err("Node task changed; reload and try again".into());
        }
        // A graph revision can retire every attempt even on an approved Run.
        // A pending history edit still owns its session until the next Started.
        let editing_history = self
            .state
            .nodes
            .get(node)
            .is_some_and(|state| state.turn.edit_execution_id().is_some());
        if editing_history
            || self.state.executions.iter().rev().any(|execution| {
                execution.node == node
                    && (execution.status == "running"
                        || !self.state.superseded_execution_ids.contains(&execution.id))
            })
        {
            return Err("Node has already started; reload before editing its task".into());
        }
        let task = task.trim();
        self.state.mode.compile_view().graph.validate_task(node, task)?;
        if current.task == task {
            return Ok(Vec::new());
        }
        Ok(vec![EventKind::NodeTaskUpdated {
            node: node.into(),
            task: task.into(),
        }])
    }

    /// Snapshot the authoritative committed graph and completed nodes when a
    /// Planner tool starts. Rerun risk includes finished work even when
    /// read_graph still reports it as awaiting_integration.
    pub fn planner_revision_context(&self) -> PlannerRevisionContext {
        PlannerRevisionContext {
            graph: self.state.mode.compile_view().graph.clone(),
            completed_nodes: self
                .state
                .nodes
                .iter()
                .filter(|(_, node)| node.status == crate::model::NodePhase::Completed)
                .map(|(name, _)| name.clone())
                .collect(),
            approved: self.state.approved(),
        }
    }

    /// Preview a committed revision's status transitions without changing the Run.
    /// Only read_graph distinguishes finished private work from delivered results.
    pub(crate) fn planner_node_statuses(&self, candidate: &Graph) -> BTreeMap<String, String> {
        let affected = if self.state.mode.compile_view().graph != *candidate
            && (self.state.approved() || !self.state.executions.is_empty())
        {
            self.revision_affected(candidate)
        } else {
            BTreeSet::new()
        };
        let withdrawals = self.state.preview_feedback_withdrawals(&affected);
        let composing: BTreeSet<_> = self
            .state
            .mode.compile_view().mergers
            .iter()
            .filter(|merger| merger.status == "running")
            .filter_map(|merger| merger.merger_node())
            .collect();
        // A downstream handoff advances the live slot head of every ancestor.
        // Delivery, however, uses each producer's own latest surviving attempt.
        let superseded: BTreeSet<_> = self.state.superseded_execution_ids.iter().collect();
        let mut latest = BTreeMap::new();
        for execution in &self.state.executions {
            if execution.status == "completed" && !superseded.contains(&execution.id) {
                latest.insert(execution.node.as_str(), execution);
            }
        }
        let published: BTreeSet<_> = self.state.mode.compile_view().published.heads.iter().collect();
        let entry_result = self.state.mode.compile_view().published.execution.as_ref()
            .filter(|entry| entry.status == "completed")
            .and_then(|entry| entry.result.as_ref());
        // A later business entry can replace a result without rewriting
        // its attempt. Use the same delivery evidence for restored work.
        let completed_status = |attempt: Option<&Execution>, result: Option<&crate::environment::CompositeResult>| {
            let entry = entry_result.filter(|entry| {
                result.is_some_and(|result| result.generation == entry.generation)
            });
            let head = entry.map(|result| &result.code_ref)
                .or_else(|| attempt.and_then(|attempt| attempt.after.as_ref()));
            if head.is_some_and(|head| {
                head.is_empty() || published.contains(head)
                    || (entry.is_some() && self.state.mode.compile_view().published.head.as_ref() == Some(head))
            }) {
                "completed"
            } else {
                "awaiting_integration"
            }
        };
        let planner_status = |phase: NodePhase| match phase {
            NodePhase::Dirty | NodePhase::Blocked => NodePhase::Waiting.as_str(),
            phase => phase.as_str(),
        };
        candidate
            .nodes
            .iter()
            .map(|node| {
                use crate::model::FeedbackPreview;
                let status = match (self.state.nodes.get(&node.id), withdrawals.get(&node.id)) {
                    (None, _) | (_, Some(FeedbackPreview::Waiting)) => NodePhase::Waiting.as_str(),
                    (Some(state), _) if affected.contains(&node.id) => planner_status(state.invalidated_status()),
                    (_, Some(FeedbackPreview::Completed(anchor))) => {
                        completed_status(Some(anchor), anchor.result.as_ref())
                    }
                    (Some(state), None) if state.status == NodePhase::Completed => {
                        completed_status(latest.get(node.id.as_str()).copied(), state.result.as_ref())
                    }
                    (Some(state), None) => planner_status(state.visible_phase(composing.contains(node.id.as_str()))),
                };
                (node.id.clone(), status.into())
            })
            .collect()
    }

    /// Nodes whose work or dependencies change, plus consumers of those nodes.
    /// Removed nodes must also finish before their execution state is discarded.
    pub fn revision_affected(&self, graph: &Graph) -> BTreeSet<String> {
        RevisionDelta::between(&self.state.mode.compile_view().graph, graph).affected
    }

    /// Nodes whose workspace results have already been published to source in
    /// this Run. They may be reworked (task/input edits), never removed — even
    /// while a rework is pending (`dirty`). Completed nodes in a newer private
    /// batch whose heads have not been delivered yet remain removable.
    #[cfg(test)]
    pub(crate) fn published_node_ids(&self) -> Vec<String> {
        self.delivery_protected_nodes(&[])
    }

    /// A draft may wait for workers to drain. Protect live source writers
    /// during that wait without recording them as successfully delivered.
    pub(crate) fn planner_unremovable_nodes(&self) -> Vec<String> {
        let pinned = self.state.mode.compile_view().publication.as_ref()
            .filter(|_| self.state.phase.publishing())
            .map_or(&[][..], |publication| publication.heads.as_slice());
        let mut protected = self.delivery_protected_nodes(pinned);
        if self.state.is_compile() {
            protected.extend(self.state.executions.iter()
                .filter(|e| e.status == "running" && self.state.execution_in_source(e))
                .map(|e| e.node.clone()));
            protected.sort();
            protected.dedup();
        }
        protected
    }

    fn delivery_protected_nodes(&self, pinned: &[String]) -> Vec<String> {
        let dag = self.state.is_compile();
        if !dag && self.state.mode.compile_view().published.head.is_none() && pinned.is_empty() {
            return Vec::new();
        }
        let delivered = |head: &String| self.state.mode.compile_view().published.heads.contains(head) || pinned.contains(head);
        let mut published = BTreeSet::new();
        let mut delivered_attempts = BTreeSet::new();
        // The publication receipt need only name the repaired result.
        // Reverse feedback edges also carried files into that result.
        let reviewers: BTreeSet<_> = self.state.mode.compile_view().published.heads.iter().chain(pinned)
            .filter_map(|head| self.state.mode.compile_view().feedback.dependencies.get(head))
            .flatten()
            .collect();
        for execution in &self.state.executions {
            // A completed DAG source writer is delivered immediately, even
            // in an all-shared graph. Rework cannot undo that earlier write.
            if dag && execution.status == "completed" && execution.after.as_deref() == Some("") {
                // Its parents have their own delivery evidence; unlike an
                // inherited private checkout, this cwd carries no lineage.
                published.insert(execution.node.clone());
            } else if reviewers.contains(&execution.id)
                || execution.after.as_ref().is_some_and(|head| !head.is_empty() && delivered(head))
            {
                published.insert(execution.node.clone());
                published.extend(execution.workspace_lineage.iter().cloned());
                delivered_attempts.insert(execution.id.as_str());
            }
        }
        // A fan-out input may have been copied, not physically inherited. Use
        // its producer's dispatch-time topology, never the latest revision.
        let mut revisions = Vec::new();
        for event in &self.state.events {
            if delivered_attempts.is_empty() { break; }
            match &event.kind {
                EventKind::Created { graph, .. } | EventKind::DraftEdited { graph, .. }
                | EventKind::ManualGraphRevised { graph, .. }
                | EventKind::GraphRevised { graph: Some(graph), .. } => revisions.push((graph, Vec::new())),
                EventKind::Started { execution, .. } if delivered_attempts.remove(execution.id.as_str())
                    && !self.state.is_standalone(execution) => {
                    if let Some((_, roots)) = revisions.last_mut() {
                        roots.push(execution.node.as_str());
                    }
                }
                _ => {}
            }
        }
        // Resolve every delivered producer in a revision in one walk. Only
        // historical revisions require a temporary dispatch-time index.
        for (graph, roots) in revisions {
            if roots.is_empty() { continue; }
            let historical;
            let parents = if graph == &self.state.mode.compile_view().graph {
                self.state.compiled_graph().parent_index()
            } else {
                historical = crate::compiler::DependencyIndex::parents(graph);
                &historical
            };
            published.extend(parents.reachable(roots));
        }
        self.state
            .nodes
            .iter()
            .filter(|(id, node)| {
                published.contains(id.as_str())
                    || (node.status == crate::model::NodePhase::Completed
                        && node.head.as_ref().is_some_and(|head| head.is_empty() || delivered(head)))
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) fn removes_delivery_inputs(&self, graph: &Graph, pinned: &[String]) -> bool {
        let protected = self.delivery_protected_nodes(pinned);
        if protected.is_empty() {
            return false;
        }
        let names: BTreeSet<_> = graph.nodes.iter().map(|node| node.id.as_str()).collect();
        protected.iter().any(|id| !names.contains(id.as_str()))
    }

    pub(crate) fn validate_published_nodes(&self, graph: &Graph) -> Result<(), String> {
        if self.removes_delivery_inputs(graph, &[]) {
            return Err("Cannot remove already published nodes from this run".into());
        }
        Ok(())
    }

    fn draft_revision_invalidations(&self, compiled: &CompiledGraph) -> Result<Vec<String>, String> {
        let graph = compiled.graph();
        self.validate_published_nodes(graph)?;
        if self.state.executions.is_empty() || self.state.mode.compile_view().graph == *graph {
            return Ok(Vec::new());
        }
        Ok(compiled.revision_delta(&self.state.mode.compile_view().graph).into_invalidated().into_iter().collect())
    }

    /// A running repair also owns its applied reviewers' sealed inputs.
    /// Their reverse edges are deliberately not graph dependencies.
    pub(super) fn affected_writer(&self, name: &str, affected: &BTreeSet<String>) -> bool {
        affected.contains(name)
            || self.state.nodes.get(name).is_some_and(|node| {
                !node.feedback_inputs.is_empty()
                    && self.state.executions.iter().any(|sender| {
                        node.feedback_inputs.contains_key(&sender.id)
                            && affected.contains(&sender.node)
                    })
            })
    }

    /// Use the same writer set when draining a revision and when committing it.
    fn revision_writers<'a>(
        &'a self, affected: &'a BTreeSet<String>,
    ) -> impl Iterator<Item = &'a Execution> {
        self.state.live_graph_writers().filter_map(move |(node, writer)| {
            node.is_none_or(|name| self.affected_writer(name, affected)).then_some(writer)
        })
    }
}
