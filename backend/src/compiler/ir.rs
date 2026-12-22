//! Graph inputs and compiled output are independent of Run state and replay.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub task: String,
    /// Absent in graphs saved before per-node workspace selection.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "workspace_choice"
    )]
    pub isolated_workspace: Option<bool>,
}

// Missing is a legacy node, but a supplied Graph IR value must be a boolean.
fn workspace_choice<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub feedback: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

impl Graph {
    pub(crate) fn planner_workspaces(&self) -> bool {
        self.nodes
            .iter()
            .any(|node| node.isolated_workspace.is_some())
    }

    /// Keep an existing DAG distinguishable from an unannotated legacy import
    /// even when an edit removes the last explicit workspace choice.
    pub(crate) fn normalize_workspaces(&mut self, planned: bool) {
        if planned && !self.planner_workspaces() {
            for node in &mut self.nodes {
                node.isolated_workspace = Some(false);
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    pub execution_batches: Vec<Vec<String>>,
    pub root_nodes: Vec<String>,
    pub terminals: Vec<String>,
    pub warnings: Vec<String>,
}
