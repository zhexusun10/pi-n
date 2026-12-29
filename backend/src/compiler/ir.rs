//! Graph inputs and compiled output are independent of Run state and replay.
use serde::{Deserialize, Serialize};

// Serde derives also accept positional arrays. Keep the field decoder private:
// even Type::deserialize must enter through a map. Declare fields only once
// for serialization, generated TypeScript and the strict input record.
macro_rules! graph_record {
    (
        $(#[$attr:meta])*
        $vis:vis struct $name:ident {
            $(
                $(#[doc = $doc:literal])*
                $(#[serde($($serde:tt)*)])?
                $(#[ts($($ts:tt)*)])?
                $field_vis:vis $field:ident: $ty:ty,
            )*
        }
    ) => {
        #[derive(serde::Serialize)]
        $(#[$attr])*
        #[serde(rename_all = "camelCase")]
        $vis struct $name {
            $(
                $(#[doc = $doc])*
                $(#[serde($($serde)*)])?
                $(#[ts($($ts)*)])?
                $field_vis $field: $ty,
            )*
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Fields {
                    $(
                        $(#[serde($($serde)*)])?
                        $field: $ty,
                    )*
                }

                struct Record;
                impl<'de> serde::de::Visitor<'de> for Record {
                    type Value = $name;

                    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                        f.write_str(concat!(stringify!($name), " object"))
                    }

                    fn visit_map<M: serde::de::MapAccess<'de>>(self, map: M) -> Result<$name, M::Error> {
                        let Fields { $($field,)* } = serde::Deserialize::deserialize(
                            serde::de::value::MapAccessDeserializer::new(map),
                        )?;
                        Ok($name { $($field,)* })
                    }
                }

                d.deserialize_map(Record)
            }
        }
    };
}

pub(super) use graph_record;

// Only omission can select a default. A present choice is never null.
fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

graph_record! {
    #[derive(Clone, Debug, PartialEq, ts_rs::TS)]
    #[ts(rename = "GraphNode")]
    pub struct Node {
        pub id: String,
        pub task: String,
        /// Omitted workspace choices resolve to the shared source.
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        #[ts(optional, type = "boolean")]
        pub isolated_workspace: Option<bool>,
    }
}

graph_record! {
    #[derive(Clone, Debug, PartialEq, ts_rs::TS)]
    #[ts(rename = "GraphEdge")]
    pub struct Edge {
        pub from: String,
        pub to: String,
        pub feedback: bool,
    }
}

graph_record! {
    #[derive(Clone, Debug, Default, PartialEq, ts_rs::TS)]
    pub struct Graph {
        pub nodes: Vec<Node>,
        pub edges: Vec<Edge>,
    }
}

graph_record! {
    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub struct NodeEdit {
        pub id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        pub task: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        pub isolated_workspace: Option<bool>,
        #[serde(default)]
        pub delete: bool,
    }
}

graph_record! {
    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub struct EdgeEdit {
        pub from: String,
        pub to: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        pub feedback: Option<bool>,
        #[serde(default)]
        pub delete: bool,
    }
}

graph_record! {
    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub struct GraphPatch {
        #[serde(default)]
        pub nodes: Vec<NodeEdit>,
        #[serde(default)]
        pub edges: Vec<EdgeEdit>,
    }
}

graph_record! {
    struct CompileRequest {
        graph: Graph,
        previous_graph: Option<Graph>,
        final_check: Option<bool>,
        #[serde(default)]
        unremovable_nodes: Vec<String>,
        revision_context: Option<super::PlannerRevisionContext>,
    }
}

pub fn compile_json(input: &str) -> serde_json::Result<super::CompileContextOutput> {
    let request: CompileRequest = serde_json::from_str(input)?;
    Ok(super::compile_with_context(
        &request.graph,
        request.previous_graph.as_ref(),
        request.final_check.unwrap_or(true),
        &request.unremovable_nodes,
        request.revision_context.as_ref(),
    ))
}

impl Graph {
    pub(crate) fn normalize_workspaces(&mut self, allow_private: bool) {
        for node in &mut self.nodes {
            node.isolated_workspace = Some(allow_private && node.isolated_workspace == Some(true));
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    pub execution_batches: Vec<Vec<String>>,
    pub root_nodes: Vec<String>,
    pub terminals: Vec<String>,
    pub warnings: Vec<String>,
}
