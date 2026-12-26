//! Runtime planning operations.
use super::*;
use crate::compiler::RevisionDelta;

impl Runtime {
    pub fn approve(&mut self) -> Result<(), String> {
        self.require_current_file_contract()?;
        if !self.state.awaiting_approval() || self.state.graph.nodes.is_empty() {
            return Err("Only a compiled, unapproved graph can be approved".into());
        }
        let config = self.state.config.as_ref().ok_or("No graph")?;
        let repository = resolve_repository(&self.root, config)?;
        if !self.is_serial() {
            workspace::validate_compile_workspace(&repository)?;
        }
        if self.state.environment_policy.as_deref() == Some("automatic-pending") {
            let (environment, reason) = if self.batch_workspaces() {
                (
                    None,
                    "Native environments are selected at dispatch".into(),
                )
            } else {
                crate::environment_automatic::resolve(&repository, self.is_serial())?
            };
            self.emit(EventKind::EnvironmentPolicyResolved {
                environment,
                reason,
            })?;
        }
        let config = self.state.config.as_ref().ok_or("No graph")?;
        if self.is_serial() && config.environment.is_some() {
            return Err("Managed environments require explicit Graph mode; Planner/Serial keep native source semantics".into());
        }
        workspace::validate_binding(&repository)?;
        // Approval authorizes execution, not a particular workspace. Only
        // private workspace admission initializes native inputs and snapshots.
        self.emit(EventKind::Approved { base: String::new() })
    }

    pub fn edit_draft_graph(&mut self, mut graph: Graph, mut config: Config) -> Result<(), String> {
        self.require_current_file_contract()?;
        graph.normalize_workspaces(self.state.planner_workspaces());
        let editable_draft = matches!(self.state.phase.as_str(), "rejected" | "awaiting_approval")
            || (self.state.phase == "completed" && self.state.graph.nodes.is_empty());
        if self.state.run_id.is_empty() || self.state.approved || !editable_draft {
            return Err("Only an unapproved graph draft can be edited in place".into());
        }
        let previous = self.state.config.as_ref().ok_or("Missing config")?;
        config.feedback_enabled = previous.feedback_enabled;
        config.post_task_review = previous.post_task_review;
        config.planner_write_tools = previous.planner_write_tools;
        // Editing an old draft must not import the caller's retired toggles.
        config.isolate_parallel_nodes = previous.isolate_parallel_nodes;
        config.strict_workspace_isolation = previous.strict_workspace_isolation;
        Self::validate_feedback_additions(
            &graph,
            Some(&self.state.graph),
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
        if self.state.environment_policy.is_some() {
            if config.environment.is_some() && config.environment != previous.environment {
                return Err("Environment policy is Runtime-owned; draft edits cannot select or override an environment".into());
            }
            config.environment = previous.environment.clone();
        }
        if config.environment != previous.environment && self.state.environment_baseline.is_some() {
            return Err(
                "Environment domain is already initialized for this workspace execution".into(),
            );
        }
        let repository = resolve_repository(&self.root, &config)?;
        workspace::validate_compile_workspace(&repository)?;
        compile(&graph, true)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        #[cfg(feature = "fixture")]
        if !known_engine(&config.engine) {
            return Err("Unknown test actuator".into());
        }
        config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
        // max_parallel = 0 uses DEFAULT_MAX_PARALLEL; positive values are capped at MAX_GRAPH_NODE_WORKERS.
        config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
        #[cfg(not(feature = "fixture"))]
        if self.state.isolated_workspaces.is_none() {
            crate::native::require_graph_execution()?;
        }
        let invalidated = Some(self.draft_revision_invalidations(&graph)?);
        self.emit(EventKind::DraftEdited { graph, config, invalidated })
    }

    pub fn update_draft_graph(
        &mut self,
        mut graph: Graph,
        planning_id: String,
        planning: PlanningSummary,
    ) -> Result<(), String> {
        self.require_current_file_contract()?;
        if self.state.approved {
            return self.revise_graph(graph, planning);
        }
        graph.normalize_workspaces(self.state.planner_workspaces());
        self.validate_feedback_revision(&graph)?;
        resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        compile(&graph, true)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        let invalidated = self.draft_revision_invalidations(&graph)?;
        let graph = (graph != self.state.graph).then_some(graph);
        self.emit(EventKind::GraphRevised {
            graph,
            planning_id,
            planning,
            invalidated,
            source_head: None,
        })
    }

    /// Replace only an unstarted node's task, without resetting the Run or its state.
    pub fn update_unstarted_node_task(
        &mut self,
        node: &str,
        old_task: &str,
        task: &str,
    ) -> Result<(), String> {
        self.require_current_file_contract()?;
        if self.state.run_id.is_empty() || self.is_serial() {
            return Err("Node task edits require an existing Graph run".into());
        }
        let current = self
            .state
            .graph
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
            .is_some_and(|state| state.edit_execution_id.is_some());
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
        if task.is_empty() {
            return Err("Enter a node task".into());
        }
        if current.task == task {
            return Ok(());
        }
        let mut graph = self.state.graph.clone();
        graph
            .nodes
            .iter_mut()
            .find(|item| item.id == node)
            .unwrap()
            .task = task.into();
        compile(&graph, true)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        self.emit(EventKind::NodeTaskUpdated {
            node: node.into(),
            task: task.into(),
        })
    }

    /// Add exactly one node to the current graph, preserving Planner history.
    /// The caller holds the Run mutex and excludes concurrent Planner turns.
    pub fn add_manual_node(&mut self, mut request: ManualNodeRequest) -> Result<(), String> {
        self.require_current_file_contract()?;
        if self.state.run_id.is_empty() || self.is_serial() {
            return Err("Manual nodes require an existing Graph run".into());
        }
        // A launched published result owns a physical workspace and commits its
        // own phase when it finishes. A concurrent revision could otherwise
        // dispatch a second writer or have its phase overwritten on settlement.
        if self.result_writer_active() {
            return Err("Wait for the published result to finish before adding a node".into());
        }
        if matches!(
            self.state.phase.as_str(),
            "publishing" | "merging" | "publication_failed" | "followup"
        ) || self
            .state
            .mergers
            .iter()
            .any(|merger| merger.status == "running")
            || self.state.nodes.values().any(|node| node.pending_intent() == TurnIntent::Standalone)
        {
            return Err(
                "Wait for publication or the active follow-up to finish before adding a node"
                    .into(),
            );
        }
        // Existing Runs freeze their session-level Feedback setting.
        let feedback_enabled = self
            .state
            .config
            .as_ref()
            .is_some_and(|config| config.feedback_enabled);
        if request.feedback && !feedback_enabled {
            return Err("Enable Feedback in Settings before adding a feedback edge".into());
        }
        request.node.id = request.node.id.trim().to_string();
        if request.feedback && request.to.as_deref().unwrap_or("").is_empty() {
            return Err("A feedback edge requires a target node".into());
        }
        let mut graph = self.state.graph.clone();
        if let Some(from) = &request.from {
            graph.edges.push(Edge {
                from: from.clone(),
                to: request.node.id.clone(),
                feedback: false,
            });
        }
        if let Some(to) = &request.to {
            graph.edges.push(Edge {
                from: request.node.id.clone(),
                to: to.clone(),
                feedback: request.feedback,
            });
        }
        graph.nodes.push(request.node);
        // Share the compiler's canonical transitive reduction so both direct
        // edge splits and multi-hop indirect paths prune redundant dependencies
        // instead of rejecting with E209.
        crate::compiler::transitive_reduce(&mut graph);
        compile(&graph, true).map_err(|errors| {
            errors
                .into_iter()
                .map(|error| format!("{}: {}", error.code, error.message))
                .collect::<Vec<_>>()
                .join("\n")
        })?;

        let delta = RevisionDelta::between(&self.state.graph, &graph);
        let mut confirmation_scope = delta.affected.clone();
        if request.feedback {
            if let Some(to) = &request.to {
                // Feedback does not invalidate immediately, but an applied
                // verdict can later re-run the target and its descendants.
                confirmation_scope.extend(downstream(&graph, to));
            }
        }
        self.validate_manual_confirmations(&confirmation_scope, &request.confirmed_completed)?;
        if self.revision_writers_active(&delta.affected) {
            return Err("Pause or wait for affected running nodes before adding this node".into());
        }
        if !self.state.approved {
            let editable_draft =
                matches!(self.state.phase.as_str(), "rejected" | "awaiting_approval")
                    || (self.state.phase == "completed" && self.state.graph.nodes.is_empty());
            if !editable_draft {
                return Err("Only an unapproved graph draft can be edited in place".into());
            }
            if self.state.executions.is_empty() {
                return self
                    .edit_draft_graph(graph, self.state.config.clone().ok_or("Missing config")?);
            }
            // Post-review manual insertions retain their confirmation and edit history.
        }
        resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        self.emit(EventKind::ManualGraphRevised {
            graph,
            invalidated: delta.into_invalidated().into_iter().collect(),
            source_head: None,
        })?;
        if self.state.approved && !self.active() {
            let _ = self.retire_idle_workspace_slots();
        }
        Ok(())
    }

    fn validate_manual_confirmations(
        &self,
        scope: &BTreeSet<String>,
        confirmations: &[ManualNodeConfirmation],
    ) -> Result<(), String> {
        if !scope.iter().any(|name| {
            self.state
                .nodes
                .get(name)
                .is_some_and(|node| node.status == "completed")
        }) {
            return Ok(());
        }
        let confirmed: BTreeMap<_, _> = confirmations.iter().map(|c| (c.id.as_str(), c)).collect();
        // A shared repair can produce different files with the same revision
        // and empty head. Only accept an older client's id-less confirmation
        // when those fields identify at most one result, including retired ones.
        let superseded: BTreeSet<_> = self.state.superseded_execution_ids.iter().collect();
        let mut attempts = BTreeMap::new();
        for execution in &self.state.executions {
            if execution.status != "completed" || !scope.contains(&execution.node) {
                continue;
            }
            let (latest, matches) = attempts.entry(&execution.node).or_insert((None, 0));
            if !superseded.contains(&execution.id) {
                *latest = Some(&execution.id);
            }
            if self.state.nodes.get(&execution.node).is_some_and(|node| {
                execution.revision == node.revision && execution.after == node.head
            }) {
                *matches += 1;
            }
        }
        for name in scope {
            let Some(node) = self
                .state
                .nodes
                .get(name)
                .filter(|n| n.status == "completed")
            else {
                continue;
            };
            let (latest, matches) = attempts.get(name).copied().unwrap_or_default();
            if !confirmed.get(name.as_str()).is_some_and(|c| {
                c.revision == node.revision
                    && c.head == node.head
                    && c.execution_id
                        .as_ref()
                        .map_or(matches <= 1, |id| latest == Some(id))
            }) {
                return Err("Completed results changed or require confirmation; review the graph and confirm again".into());
            }
        }
        Ok(())
    }

    /// Snapshot the authoritative committed graph and completed nodes when a
    /// Planner tool starts. Rerun risk includes finished work even when
    /// read_graph still reports it as awaiting_integration.
    pub fn planner_revision_context(&self) -> PlannerRevisionContext {
        PlannerRevisionContext {
            graph: self.state.graph.clone(),
            completed_nodes: self
                .state
                .nodes
                .iter()
                .filter(|(_, node)| node.status == "completed")
                .map(|(name, _)| name.clone())
                .collect(),
            approved: self.state.approved,
        }
    }

    /// Preview a committed revision's status transitions without changing the Run.
    /// Only read_graph distinguishes finished private work from delivered results.
    pub(crate) fn planner_node_statuses(&self, candidate: &Graph) -> BTreeMap<String, String> {
        let invalidated = if self.state.graph != *candidate
            && (self.state.approved || !self.state.executions.is_empty())
        {
            RevisionDelta::between(&self.state.graph, candidate).into_invalidated()
        } else {
            BTreeSet::new()
        };
        let composing: BTreeSet<_> = self
            .state
            .mergers
            .iter()
            .filter(|merger| merger.status == "running")
            .filter_map(|merger| merger.node.strip_prefix("merge:"))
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
        let published: BTreeSet<_> = self.state.published_heads.iter().collect();
        let entry_result = self.state.result_execution.as_ref()
            .filter(|entry| entry.status == "completed")
            .and_then(|entry| entry.result.as_ref());
        candidate
            .nodes
            .iter()
            .map(|node| {
                let status = match self.state.nodes.get(&node.id) {
                    None => "waiting",
                    Some(state) if invalidated.contains(&node.id) => state.invalidated_status(),
                    Some(state) if state.status == "completed" => {
                        // A later business entry is an independent writer: it
                        // replaces the node result without rewriting its attempt.
                        let entry = entry_result.filter(|entry| {
                            state.result.as_ref().is_some_and(|result| result.generation == entry.generation)
                        });
                        let head = entry.map(|result| &result.code_ref)
                            .or_else(|| latest.get(node.id.as_str()).and_then(|attempt| attempt.after.as_ref()))
                            .or(state.head.as_ref()); // Legacy snapshot without attempt evidence.
                        if head.is_some_and(|head| {
                            head.is_empty() // Direct source writer.
                                || published.contains(head)
                                || (entry.is_some() && self.state.published_head.as_ref() == Some(head))
                        }) {
                            "completed"
                        } else {
                            "awaiting_integration"
                        }
                    }
                    Some(state) => state.visible_status(composing.contains(node.id.as_str())),
                };
                let status = match status {
                    "dirty" | "blocked" => "waiting",
                    status => status,
                };
                (node.id.clone(), status.into())
            })
            .collect()
    }

    /// Nodes whose work or dependencies change, plus consumers of those nodes.
    /// Removed nodes must also finish before their execution state is discarded.
    pub fn revision_affected(&self, graph: &Graph) -> BTreeSet<String> {
        RevisionDelta::between(&self.state.graph, graph).affected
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
        let pinned = self.state.publication.as_ref()
            .filter(|_| matches!(self.state.phase.as_str(), "publishing" | "merging"))
            .map_or(&[][..], |publication| publication.heads.as_slice());
        let mut protected = self.delivery_protected_nodes(pinned);
        if self.state.planner_workspaces() {
            protected.extend(self.state.executions.iter()
                .filter(|e| e.status == "running" && self.state.execution_in_source(e))
                .map(|e| e.node.clone()));
            protected.sort();
            protected.dedup();
        }
        protected
    }

    fn delivery_protected_nodes(&self, pinned: &[String]) -> Vec<String> {
        let dag = self.state.planner_workspaces();
        if !dag && self.state.published_head.is_none() && pinned.is_empty() {
            return Vec::new();
        }
        let delivered = |head: &String| self.state.published_heads.contains(head) || pinned.contains(head);
        let mut published = BTreeSet::new();
        let mut delivered_attempts = BTreeSet::new();
        // The publication receipt need only name the repaired result.
        // Reverse feedback edges also carried files into that result.
        let reviewers: BTreeSet<_> = self.state.published_heads.iter().chain(pinned)
            .filter_map(|head| self.state.feedback_dependencies.get(head))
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
        let mut topology = None;
        for event in &self.state.events {
            if delivered_attempts.is_empty() { break; }
            match &event.kind {
                EventKind::Created { graph, .. } | EventKind::DraftEdited { graph, .. }
                | EventKind::ManualGraphRevised { graph, .. }
                | EventKind::GraphRevised { graph: Some(graph), .. } => topology = Some(graph),
                EventKind::Started { execution, .. } if delivered_attempts.remove(execution.id.as_str())
                    && !self.state.is_standalone(execution) => {
                    if let Some(graph) = topology {
                        published.extend(Self::dependency_ancestors_in(graph, &execution.node));
                    }
                }
                _ => {}
            }
        }
        self.state
            .nodes
            .iter()
            .filter(|(id, node)| {
                published.contains(id.as_str())
                    || (node.status == "completed"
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

    fn draft_revision_invalidations(&self, graph: &Graph) -> Result<Vec<String>, String> {
        self.validate_published_nodes(graph)?;
        if self.state.executions.is_empty() || self.state.graph == *graph {
            return Ok(Vec::new());
        }
        Ok(RevisionDelta::between(&self.state.graph, graph).into_invalidated().into_iter().collect())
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
    pub(crate) fn revision_writers_active(&self, affected: &BTreeSet<String>) -> bool {
        self.state
            .executions
            .iter()
            .any(|execution| {
                execution.status == "running" && self.affected_writer(&execution.node, affected)
            })
            || self.state.mergers.iter().any(|merger| {
                merger.status == "running"
                    && merger
                        .node
                        .strip_prefix("merge:")
                        .is_none_or(|node| self.affected_writer(node, affected))
            })
    }

    /// Apply a planner revision without discarding unrelated work. The caller
    /// must wait for any affected in-flight execution before replacing the graph.
    pub fn revise_graph(&mut self, graph: Graph, mut planning: PlanningSummary) -> Result<(), String> {
        self.commit_graph_revision(graph, &mut planning, None)
    }

    pub(crate) fn commit_graph_revision(
        &mut self,
        mut graph: Graph,
        planning: &mut PlanningSummary,
        review_auto_approve: Option<bool>,
    ) -> Result<(), String> {
        self.require_current_file_contract()?;
        if self.result_writer_active() {
            return Err("Wait for the published result to finish before revising the graph".into());
        }
        if !self.state.approved
            || self.is_serial()
            || matches!(
                self.state.phase.as_str(),
                "publishing" | "merging" | "publication_failed"
            )
        {
            return Err(
                "Wait for active executions/publication before revising the approved graph".into(),
            );
        }
        resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        graph.normalize_workspaces(self.state.planner_workspaces());
        self.validate_feedback_revision(&graph)?;
        compile(&graph, true)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        self.validate_published_nodes(&graph)?;
        let delta = RevisionDelta::between(&self.state.graph, &graph);
        if self.revision_writers_active(&delta.affected) {
            return Err("Wait for affected running nodes or mergers before revising the graph".into());
        }
        // Commit the review's approval gate with its graph. If persisting the
        // gate fails, the driver must never see new work under the old approval.
        let review = if let Some(auto_approve) = review_auto_approve {
            // The exact same graph delta determines rework and its approval.
            let rework = graph.nodes.iter().any(|node| {
                delta.affected.contains(&node.id)
                    || self.state.nodes.get(&node.id).is_none_or(|state| state.status != "completed")
            });
            planning.acceptance.as_mut().ok_or("Missing review requirements")?
                .finish(&self.state, rework)?;
            Some(EventKind::PlannerReviewFinished {
                planning: planning.clone(),
                approval_required: !auto_approve && rework,
            })
        } else {
            None
        };
        // Retained workspaces keep their prepared inputs. Fresh snapshots
        // capture the current source at dispatch, including Planner writes.
        let mut events = vec![EventKind::GraphRevised {
            graph: (graph != self.state.graph).then_some(graph),
            planning_id: planning.planning_id.clone(),
            planning: planning.clone(),
            invalidated: delta.into_invalidated().into_iter().collect(),
            source_head: None,
        }];
        events.extend(review);
        self.emit_outputs(events)?;
        if self.state.approved && !self.active() {
            let _ = self.retire_idle_workspace_slots();
        }
        Ok(())
    }

    /// Synchronize this conversation's model selection to unstarted and failed
    /// nodes. Never dispatch jobs, rewrite history, or touch another Run's settings.
    pub fn update_node_models(&mut self, config: &Config) -> Result<(), String> {
        crate::runtime::validate_run_settings(config)?;
        let Some(original) = self.state.config.as_ref() else {
            return Ok(());
        };
        // The event only records the conversation selection and never rewrites
        // results, publication evidence, or already-executed nodes, so it is
        // safe in every phase.
        let settings = RunModelConfig::from_config(config);
        let previous = self
            .state
            .model_config
            .clone()
            .unwrap_or_else(|| RunModelConfig::from_config(original));
        if settings == previous {
            // A previous save may have happened while a node was still running.
            // Reconcile it once failed even when this save is otherwise unchanged.
            return self.sync_failed_node_models(None);
        }
        let node_settings = settings.node_agent_settings();
        let previous_node = previous.node_agent_settings();
        if node_settings.model.is_empty() && !previous_node.model.is_empty() {
            return Ok(());
        }
        // A Compile conversation can have a Planner before it has a saved
        // execution model. Persist the role selection without retargeting nodes.
        let nodes = if node_settings.model.is_empty() || node_settings == previous_node {
            // Planner changes are conversation settings only; they
            // must never opt a failed Node Agent attempt into Continue.
            Vec::new()
        } else {
            let started: BTreeSet<_> = self
                .state
                .executions
                .iter()
                .map(|execution| execution.node.as_str())
                .collect();
            // A node's own composition failure is projected as blocked, unlike
            // descendants blocked only by an upstream failure.
            let preparation_failures = self.state.own_blocked_failures();
            self.state
                .nodes
                .iter()
                .filter_map(|(name, node)| {
                    let unstarted = matches!(node.status.as_str(), "waiting" | "blocked" | "dirty")
                        && !started.contains(name.as_str());
                    let failed = node.status == "failed"
                        && self
                            .state
                            .executions
                            .iter()
                            .rev()
                            .find(|execution| {
                                execution.node == *name
                                    && !self.state.superseded_execution_ids.contains(&execution.id)
                            })
                            .is_some_and(|execution| execution.status == "failed");
                    (!node.model_override
                        && (unstarted || failed || preparation_failures.contains(name.as_str()))
                        && node.model_config.as_ref().unwrap_or(&previous_node) != &node_settings)
                        .then(|| name.clone())
                })
                .collect()
        };
        self.emit(EventKind::ConversationModelsUpdated { settings, nodes })?;
        self.sync_failed_node_models(None)
    }

    /// A model change saved while an attempt was running must take effect if
    /// that attempt later fails, but never alter a live or completed writer.
    /// Reconciliation also repairs Runs saved by older backends before retry.
    pub(super) fn sync_failed_node_models(
        &mut self,
        only: Option<&[String]>,
    ) -> Result<(), String> {
        let Some(settings) = self.state.model_config.clone() else {
            return Ok(());
        };
        let Some(original) = self.state.config.as_ref() else {
            return Ok(());
        };
        let node_settings = settings.node_agent_settings();
        if node_settings.model.is_empty() {
            return Ok(());
        }
        let original_node = original.node_agent_settings();
        let preparation_failures = std::cell::OnceCell::new();
        let nodes: Vec<_> = self
            .state
            .nodes
            .iter()
            .filter_map(|(name, node)| {
                if node.model_override || only.is_some_and(|names| !names.contains(name)) {
                    return None;
                }
                let failed = node.status == "failed"
                    && self
                        .state
                        .executions
                        .iter()
                        .rev()
                        .find(|execution| {
                            execution.node == *name
                                && !self.state.superseded_execution_ids.contains(&execution.id)
                        })
                        .is_some_and(|execution| execution.status == "failed");
                let blocked = node.status == "blocked" && preparation_failures
                    .get_or_init(|| self.state.own_blocked_failures())
                    .contains(name.as_str());
                ((failed || blocked)
                    && node.model_config.as_ref().unwrap_or(&original_node) != &node_settings)
                    .then(|| name.clone())
            })
            .collect();
        if nodes.is_empty() {
            return Ok(());
        }
        self.emit(EventKind::ConversationModelsUpdated { settings, nodes })
    }
}
