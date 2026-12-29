//! Immutable topology of one normalized Compile revision. The original edge
//! order is part of dispatch semantics, independent of the sorted Plan layers.
use super::{DependencyIndex, Diagnostic, Edge, Graph, Plan, RevisionDelta};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

#[cfg(test)]
thread_local! {
    static BUILDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// A checkpoint can describe execution order. Only a successful validation
/// in this process can authorize reusing an artifact for a new graph edit.
#[derive(Debug)]
enum PlanSource {
    Validated(Plan),
    Projection(Option<Plan>),
}

impl PlanSource {
    fn plan(&self) -> Option<&Plan> {
        match self {
            Self::Validated(plan) => Some(plan),
            Self::Projection(plan) => plan.as_ref(),
        }
    }
}

#[derive(Debug)]
pub struct CompiledGraph {
    graph: Graph,
    plan: PlanSource,
    parents: DependencyIndex,
    children: DependencyIndex,
    layers: HashMap<String, usize>,
    feedback: HashMap<String, usize>,
}

impl CompiledGraph {
    pub(crate) fn compile(graph: &Graph) -> Result<Arc<Self>, Vec<Diagnostic>> {
        let plan = super::compile(graph, true)?;
        Ok(Self::index(graph, PlanSource::Validated(plan)))
    }

    pub(crate) fn for_revision(
        graph: &Graph,
        previous: Option<&Arc<Self>>,
    ) -> Result<Arc<Self>, Vec<Diagnostic>> {
        if let Some(prior) = previous.filter(|prior| {
            matches!(prior.plan, PlanSource::Validated(_)) && prior.graph() == graph
        }) {
            return Ok(Arc::clone(prior));
        }
        Self::compile(graph)
    }

    /// Restore indexes for an existing projection. No rank or terminal is
    /// inferred for a projection without a committed plan.
    pub(crate) fn from_projection(graph: &Graph, plan: Option<Plan>) -> Arc<Self> {
        Self::index(graph, PlanSource::Projection(plan))
    }

    fn index(graph: &Graph, plan: PlanSource) -> Arc<Self> {
        #[cfg(test)]
        BUILDS.with(|count| count.set(count.get() + 1));
        let mut parents = DependencyIndex::default();
        let mut children = DependencyIndex::default();
        let mut feedback = HashMap::new();
        for (index, edge) in graph.edges.iter().enumerate() {
            if edge.feedback {
                feedback.insert(edge.from.clone(), index);
            } else {
                parents.connect(&edge.to, &edge.from);
                children.connect(&edge.from, &edge.to);
            }
        }
        let mut layers = HashMap::with_capacity(graph.nodes.len());
        if let Some(plan) = plan.plan() {
            for (layer, ids) in plan.execution_batches.iter().enumerate() {
                for id in ids {
                    layers.insert(id.clone(), layer);
                }
            }
        }
        Arc::new(Self {
            graph: graph.clone(),
            plan,
            parents,
            children,
            layers,
            feedback,
        })
    }

    pub fn graph(&self) -> &Graph {
        &self.graph
    }
    pub fn plan(&self) -> Option<&Plan> {
        self.plan.plan()
    }
    pub fn layer(&self, id: &str) -> Option<usize> {
        self.layers.get(id).copied()
    }
    pub fn parents(&self, id: &str) -> &[String] {
        self.parents.neighbors(id)
    }
    pub fn children(&self, id: &str) -> &[String] {
        self.children.neighbors(id)
    }
    pub fn terminals(&self) -> &[String] {
        self.plan().map_or(&[], |plan| plan.terminals.as_slice())
    }

    pub fn feedback_target(&self, id: &str) -> Option<&str> {
        self.feedback_edge(id).map(|edge| edge.to.as_str())
    }

    pub fn downstream(&self, id: &str) -> BTreeSet<String> {
        self.children.reachable([id])
    }

    pub(crate) fn feedback_edge(&self, id: &str) -> Option<&Edge> {
        self.feedback.get(id).map(|index| &self.graph.edges[*index])
    }

    pub(crate) fn child_index(&self) -> &DependencyIndex {
        &self.children
    }
    pub(crate) fn parent_index(&self) -> &DependencyIndex {
        &self.parents
    }

    pub(crate) fn revision_delta(&self, previous: &Graph) -> RevisionDelta {
        RevisionDelta::indexed(previous, &self.graph, Some(&self.children))
    }

    #[cfg(test)]
    pub(crate) fn builds() -> usize {
        BUILDS.with(std::cell::Cell::get)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projected_order_is_not_a_validation_grant_for_a_new_revision() {
        let graph: Graph = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"a","task":"work"}],
            "edges": [{"from":"a","to":"absent","feedback":false}]
        }))
        .unwrap();
        let display = super::super::compile(&Graph::default(), true).unwrap();
        let projection = CompiledGraph::from_projection(&graph, Some(display));
        let errors = CompiledGraph::for_revision(&graph, Some(&projection)).unwrap_err();
        assert!(errors.iter().any(|error| error.code == "E204"));
    }
}
