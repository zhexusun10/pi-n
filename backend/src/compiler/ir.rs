//! Graph inputs and compiled output are independent of Run state and replay.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename = "GraphNode")]
pub struct Node {
    pub id: String,
    pub task: String,
    /// Omitted workspace choices resolve to the shared source.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "workspace_choice"
    )]
    #[ts(optional, type = "boolean")]
    pub isolated_workspace: Option<bool>,
}

// Only omission can select a default. A present choice is a boolean, not null.
mod workspace_choice {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
        bool::deserialize(d).map(Some)
    }

    pub fn serialize<S: Serializer>(choice: &Option<bool>, serializer: S) -> Result<S::Ok, S::Error> {
        choice.serialize(serializer)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
#[ts(rename = "GraphEdge")]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub feedback: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

impl Graph {
    pub(crate) fn normalize_workspaces(&mut self, allow_private: bool) {
        for node in &mut self.nodes {
            node.isolated_workspace = Some(allow_private && node.isolated_workspace == Some(true));
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    pub execution_batches: Vec<Vec<String>>,
    pub root_nodes: Vec<String>,
    pub terminals: Vec<String>,
    pub warnings: Vec<String>,
}
