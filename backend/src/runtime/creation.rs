//! Compile creation. Only a graph can be a proposal for approval.
use super::*;
use crate::model::RunPhase;

// Keep validation separate from the transaction. A failed SQLite write
// is not a bad graph, even when both diagnostics are plain text.
pub(crate) enum CreationError {
    Invalid(String),
    Commit(String),
}

impl From<String> for CreationError {
    fn from(message: String) -> Self { Self::Invalid(message) }
}

impl From<&str> for CreationError {
    fn from(message: &str) -> Self { Self::Invalid(message.into()) }
}

impl CreationError {
    fn message(self) -> String {
        match self {
            Self::Invalid(message) | Self::Commit(message) => message,
        }
    }
}

enum Creation<'a> {
    Planned,
    ManualGraph(Option<&'a crate::store::CommandReceipt>),
}

impl Runtime {
    pub fn create(&mut self, graph: Graph, config: Config) -> Result<(), String> {
        self.create_with_goal(String::new(), graph, config)
    }

    pub fn create_with_goal(
        &mut self,
        goal: String,
        graph: Graph,
        config: Config,
    ) -> Result<(), String> {
        self.create_with_planning(goal, graph, config, None, None)
    }

    pub fn create_with_planning(
        &mut self,
        goal: String,
        graph: Graph,
        config: Config,
        planning_id: Option<String>,
        planning: Option<crate::model::PlanningSummary>,
    ) -> Result<(), String> {
        self.create_run(
            goal,
            graph,
            config,
            planning_id,
            planning,
            Creation::Planned,
        ).map_err(CreationError::message)
    }

    pub(crate) fn commit_initial_plan(
        &mut self,
        graph: Graph,
        config: Config,
        summary: &crate::model::PlanningSummary,
    ) -> Result<(), String> {
        if self.state.phase != RunPhase::Planning
            || self.state.mode.compile_view().planning_id.as_ref() != Some(&summary.planning_id)
            || self.state.plan_type() != summary.plan_type.as_deref()
        {
            return Err("Initial planning attempt changed before commit".into());
        }
        self.create_run(
            self.state.original_goal.clone(),
            graph,
            config,
            Some(summary.planning_id.clone()),
            Some(summary.clone()),
            Creation::Planned,
        ).map_err(CreationError::message)
    }

    pub(crate) fn create_manual_graph(
        &mut self,
        goal: String,
        graph: Graph,
        config: Config,
        receipt: Option<&crate::store::CommandReceipt>,
    ) -> Result<(), CreationError> {
        self.create_run(
            goal,
            graph,
            config,
            None,
            None,
            Creation::ManualGraph(receipt),
        )
    }

    fn create_run(
        &mut self,
        goal: String,
        mut graph: Graph,
        config: Config,
        planning_id: Option<String>,
        planning: Option<crate::model::PlanningSummary>,
        creation: Creation<'_>,
    ) -> Result<(), CreationError> {
        if self.active() {
            return Err("Pause and wait for the current executions to finish first".into());
        }
        let mut config = config;
        let completing_planning = self.state.phase == RunPhase::Planning
            && planning_id.is_some()
            && self.state.mode.compile_view().planning_id == planning_id;
        if completing_planning {
            if let Some(frozen) = &self.state.mode.compile_view().config {
                config.apply_workspace_preferences(frozen);
            }
        } else {
            self.apply_graph_settings(&mut config)?;
        }
        graph.normalize_workspaces(config.isolated_workspaces_enabled);
        Self::validate_feedback_additions(&graph, None, config.feedback_enabled)?;
        if planning.as_ref().and_then(|p| p.plan_type.as_deref()).is_some_and(|route| route != "graph") {
            return Err("Only Compile can create a draft".into());
        }
        let compiled = crate::compiler::CompiledGraph::compile(&graph)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        #[cfg(feature = "fixture")]
        if !known_engine(&config.engine) {
            return Err("Unknown test actuator".into());
        }
        config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
        // max_parallel = 0 uses DEFAULT_MAX_PARALLEL; positive values are capped at MAX_GRAPH_NODE_WORKERS.
        config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
        #[cfg(feature = "fixture")]
        if config.engine == "pi" && config.pi_command.trim().is_empty() {
            return Err("Test process command is required".into());
        }
        // A manual creation must reserve its destination before changing the
        // active projection or adopting attachments, even for the same project.
        let gate = (!completing_planning || !self.bound_to(&config.repository))
            .then(|| self.app.binding_gate(&config.repository))
            .transpose()?;
        let _binding = gate
            .as_ref()
            .map(|gate| {
                gate.try_read()
                    .map_err(|_| "Project removal in progress; retry the operation".to_owned())
            })
            .transpose()?;
        // A routed creation owns its empty, already registered Run. Keep
        // that projection and its version untouched until SQLite commits.
        let reserved = self.state.events.is_empty() && !self.state.run_id.is_empty();
        if let Creation::ManualGraph(Some(receipt)) = &creation {
            if !reserved || receipt.run.as_deref() != Some(self.state.run_id.as_str()) {
                return Err("Graph creation receipt belongs to a different Run".into());
            }
        }
        if !completing_planning && !reserved {
            self.replace_state(Snapshot {
                run_id: Uuid::new_v4().to_string(),
                ..Snapshot::default()
            })?;
            self.touch();
        }
        // Production workspace admission is resolved by Rust after planning;
        // it is not a frontend environment choice.
        let automatic = config.environment.is_none() && !cfg!(feature = "fixture");
        let mut attachment_texts = vec![goal.as_str()];
        attachment_texts.extend(graph.nodes.iter().map(|node| node.task.as_str()));
        crate::attachment_inputs::adopt_for_run(
            &self.root,
            &self.store,
            &self.state.run_id,
            &attachment_texts,
        )?;
        let mut events = vec![
            EventKind::Created {
                goal,
                graph,
                config,
                planning_id,
                planning,
            },
            // Nothing is allocated until the first private dispatch.
            EventKind::WorkspaceIsolationSelected { isolated: false },
        ];
        if automatic {
            events.push(EventKind::EnvironmentPolicyRequested);
        }
        let receipt = match creation {
            Creation::Planned => None,
            Creation::ManualGraph(receipt) => {
                // A manual graph is never Direct, even for one node named task.
                events.push(EventKind::Routed {
                    plan_type: "graph".into(),
                    images: None,
                });
                receipt
            }
        };
        self.commit_admitted_batch(
            events,
            None,
            crate::store::CommitOptions {
                compiled: Some(compiled),
                receipt,
                // PlanningStarted already selected the Run. Finishing a slow
                // plan (including a retry) must not steal a newer selection.
                select_run: !completing_planning,
                ..Default::default()
            },
        ).map_err(CreationError::Commit)
    }

    pub fn set_route(&mut self, plan_type: &str) -> Result<(), String> {
        if plan_type != "graph" || self.state.plan_type() != Some("graph")
            || !(self.state.awaiting_approval()
                || (!self.state.approved() && self.state.mode.compile_view().graph.nodes.is_empty()
                    && self.state.phase == RunPhase::Completed))
        {
            return Err("Invalid execution route or routing phase".into());
        }
        #[cfg(not(feature = "fixture"))]
        if self.state.mode.compile_view().isolated_workspaces.is_none() {
            crate::native::require_graph_execution()?;
        }
        if self.state.events.iter().any(|event| matches!(event.kind, EventKind::Routed { .. })) {
            return Ok(());
        }
        self.emit(EventKind::Routed { plan_type: "graph".into(), images: None })
    }
}
