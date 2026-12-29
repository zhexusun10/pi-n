//! A single source task. Only browser and V1 checkpoint projections need
//! the graph-shaped display contract. The opening/edit chain owns the text.
use super::*;
use std::borrow::Cow;

#[derive(Clone, Debug)]
pub struct DirectState {
    pub config: DirectConfig,
}

impl Snapshot {
    pub fn direct_config(&self) -> Option<&DirectConfig> {
        self.direct.as_ref().filter(|_| self.is_direct()).map(|d| &d.config)
    }

    pub fn repository(&self) -> Option<&str> {
        if self.is_direct() {
            self.direct_config().map(|c| c.repository.as_str())
        } else {
            self.config.as_ref().map(|c| c.repository.as_str())
        }
    }

    pub fn execution_config(&self) -> Option<ExecutionConfig> {
        if self.is_direct() {
            self.direct_config().map(ExecutionConfig::from)
        } else {
            self.config.as_ref().map(ExecutionConfig::from)
        }
    }

    pub(crate) fn effective_models(&self) -> Option<RunModelConfig> {
        if let Some(selection) = &self.model_config {
            return Some(selection.clone());
        }
        if self.is_direct() {
            return Some(RunModelConfig::from_execution(&self.execution_config()?));
        }
        self.config.as_ref().map(RunModelConfig::from_config)
    }

    pub fn effective_execution_config(&self) -> Option<ExecutionConfig> {
        let mut config = self.execution_config()?;
        if let Some(selection) = &self.model_config {
            config.apply_selection(selection);
        }
        Some(config)
    }

    pub(crate) fn node_agent_settings(&self) -> Option<RoleModelConfig> {
        self.execution_config().map(|cfg| cfg.node_agent_settings())
    }

    pub(crate) fn affected_nodes(&self, node: &str) -> BTreeSet<String> {
        if self.is_direct() {
            return BTreeSet::from([node.to_owned()]);
        }
        crate::compiler::downstream(&self.graph, node)
    }

    pub(crate) fn direct_node(&self) -> Option<Node> {
        self.is_direct().then(|| Node {
            id: "task".into(), task: self.original_goal.clone(), isolated_workspace: None,
        })
    }

    pub(crate) fn task_text(&self, node: &str) -> Option<&str> {
        if self.is_direct() {
            return (node == "task").then_some(self.original_goal.as_str());
        }
        self.graph.nodes.iter().find(|item| item.id == node).map(|item| item.task.as_str())
    }

    pub(crate) fn projected_graph(&self) -> Cow<'_, Graph> {
        if self.is_direct() {
            Cow::Owned(direct_graph(&self.original_goal))
        } else {
            Cow::Borrowed(&self.graph)
        }
    }

    pub(crate) fn projected_plan(&self) -> Cow<'_, Option<Plan>> {
        if !self.is_direct() { return Cow::Borrowed(&self.plan); }
        let slot = vec!["task".to_owned()];
        Cow::Owned(Some(Plan {
            execution_batches: vec![slot.clone()],
            root_nodes: slot.clone(),
            terminals: slot,
            warnings: crate::compiler::single_task_warnings("task", &self.original_goal),
        }))
    }
}
