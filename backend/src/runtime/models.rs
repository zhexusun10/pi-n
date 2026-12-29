//! Conversation model changes apply to future work and failed attempts.
//! The opening profile and all existing execution evidence stay immutable.
use super::*;

impl Runtime {
    pub fn update_node_models(&mut self, config: &Config) -> Result<(), String> {
        if let Some(event) = self.model_update_event(config)? {
            self.emit(event)?;
        }
        Ok(())
    }

    /// Prepare one event for the selection and its affected nodes. A command can
    /// seal its receipt in the same transaction without a second reconciliation.
    pub(crate) fn model_update_event(&self, config: &Config) -> Result<Option<EventKind>, String> {
        crate::runtime::validate_run_settings(config)?;
        self.model_selection_event(RunModelConfig::from_config(config))
    }

    pub(crate) fn update_execution_models(&mut self, config: &ExecutionConfig) -> Result<(), String> {
        if !self.state.is_direct() {
            return Err("A Compile conversation requires its complete model selection".into());
        }
        if let Some(event) = self.model_selection_event(RunModelConfig::from_execution(config))? {
            self.emit(event)?;
        }
        Ok(())
    }

    pub(crate) fn model_selection_event(
        &self,
        mut settings: RunModelConfig,
    ) -> Result<Option<EventKind>, String> {
        if self.state.is_direct() {
            settings.role_models.retain(|role, _| role == "nodeAgent");
        }
        settings.validate()?;
        let Some(previous) = self.state.effective_models() else {
            return Ok(None);
        };
        if settings == previous {
            // A previous save may have happened while a node was still running.
            // Reconcile it once failed even when this save is otherwise unchanged.
            return Ok(self.failed_node_models_event(None));
        }
        let node_settings = settings.node_agent_settings();
        let previous_node = previous.node_agent_settings();
        if node_settings.model.is_empty() && !previous_node.model.is_empty() {
            return Ok(None);
        }
        let changed = (node_settings != previous_node).then_some(&previous_node);
        let nodes = self.model_targets(&node_settings, changed, None);
        Ok(Some(EventKind::ConversationModelsUpdated { settings, nodes }))
    }

    /// A model change saved while an attempt was running must take effect if
    /// that attempt later fails, but never alter a live or completed writer.
    pub(super) fn sync_failed_node_models(
        &mut self,
        only: Option<&[String]>,
    ) -> Result<(), String> {
        if let Some(event) = self.failed_node_models_event(only) {
            self.emit(event)?;
        }
        Ok(())
    }

    pub(super) fn failed_node_models_event(&self, only: Option<&[String]>) -> Option<EventKind> {
        let settings = self.state.model_config.clone()?;
        let nodes = self.model_targets(&settings.node_agent_settings(), None, only);
        (!nodes.is_empty()).then_some(EventKind::ConversationModelsUpdated { settings, nodes })
    }

    fn model_targets(
        &self,
        selection: &RoleModelConfig,
        previous: Option<&RoleModelConfig>,
        only: Option<&[String]>,
    ) -> Vec<String> {
        let Some(original_node) = self.state.node_agent_settings() else { return Vec::new() };
        if selection.model.is_empty() {
            return Vec::new();
        }
        // Only a change in the execution model can affect unstarted nodes.
        // Reconciliation alone considers failed attempts and their own blocks.
        let started = previous.map(|prior| {
            let names: BTreeSet<_> = self.state.executions.iter().map(|e| e.node.as_str()).collect();
            (prior, names)
        });
        let preparation_failures = std::cell::OnceCell::new();
        self.state
            .nodes
            .iter()
            .filter_map(|(name, node)| {
                if node.model_override || only.is_some_and(|names| !names.contains(name)) {
                    return None;
                }
                if let Some((prior, names)) = &started {
                    if node.status.pending()
                        && !names.contains(name.as_str())
                        && node.model_config.as_ref().unwrap_or(prior) != selection
                    {
                        return Some(name.clone());
                    }
                }
                let failed = node.status == crate::model::NodePhase::Failed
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
                let blocked = node.status == crate::model::NodePhase::Blocked && preparation_failures
                    .get_or_init(|| self.state.own_blocked_failures())
                    .contains(name.as_str());
                ((failed || blocked)
                    && node.model_config.as_ref().unwrap_or(&original_node) != selection)
                    .then(|| name.clone())
            })
            .collect()
    }
}
