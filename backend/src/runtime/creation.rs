//! Create and bind a Run, then record the selected execution route.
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
        ).map_err(|error| match error {
            CreationError::Invalid(message) | CreationError::Commit(message) => message,
        })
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
            && self.state.planning_id == planning_id;
        if completing_planning {
            if let Some(frozen) = &self.state.config {
                config.feedback_enabled = frozen.feedback_enabled;
                config.isolated_workspaces_enabled = frozen.isolated_workspaces_enabled;
            }
        } else {
            self.apply_graph_settings(&mut config)?;
        }
        graph.normalize_workspaces(config.isolated_workspaces_enabled);
        Self::validate_feedback_additions(&graph, None, config.feedback_enabled)?;
        crate::compiler::compile_for_creation(
            &graph,
            planning.as_ref().and_then(|p| p.plan_type.as_deref()),
        )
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
                receipt,
                // PlanningStarted already selected the Run. Finishing a slow
                // plan (including a retry) must not steal a newer selection.
                select_run: !completing_planning,
                ..Default::default()
            },
        ).map_err(CreationError::Commit)
    }

    pub fn set_route(&mut self, plan_type: &str) -> Result<(), String> {
        self.set_route_with_images(plan_type, None)
    }

    pub fn set_route_with_images(
        &mut self,
        plan_type: &str,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<(), String> {
        let valid_phase = self.state.phase == RunPhase::AwaitingApproval
            || (plan_type == "graph"
                && !self.state.approved
                && self.state.graph.nodes.is_empty()
                && self.state.phase == RunPhase::Completed);
        if !valid_phase
            || !matches!(plan_type, "serial" | "graph")
            || (plan_type == "serial"
                && !(self.state.graph.nodes.len() == 1 && self.state.graph.nodes[0].id == "task"))
        {
            return Err("Invalid execution route or routing phase".into());
        }
        #[cfg(not(feature = "fixture"))]
        if plan_type == "graph" && self.state.isolated_workspaces.is_none() {
            crate::native::require_graph_execution()?;
        }
        let images = images.filter(|imgs| !imgs.is_empty());
        if self.state.plan_type.as_deref() == Some(plan_type) && images.is_none() {
            return Ok(());
        }
        self.emit(EventKind::Routed {
            plan_type: plan_type.into(),
            images,
        })
    }
}
