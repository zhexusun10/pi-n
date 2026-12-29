//! Graph-only revision analysis shared by Planner diagnostics, preview and commit.
use super::*;

#[derive(Default, PartialEq, Eq)]
struct Inputs<'a> {
    task: &'a str,
    isolated_workspace: bool,
    parents: BTreeSet<&'a str>,
    reviews: BTreeSet<&'a str>,
}

fn inputs(graph: &Graph) -> BTreeMap<&str, Inputs<'_>> {
    let mut nodes: BTreeMap<_, _> = graph
        .nodes
        .iter()
        .map(|node| {
            (
                node.id.as_str(),
                Inputs {
                    task: &node.task,
                    isolated_workspace: node.isolated_workspace.unwrap_or(false),
                    ..Default::default()
                },
            )
        })
        .collect();
    for edge in &graph.edges {
        if edge.feedback {
            if let Some(node) = nodes.get_mut(edge.from.as_str()) {
                node.reviews.insert(&edge.to);
            }
        } else if let Some(node) = nodes.get_mut(edge.to.as_str()) {
            node.parents.insert(&edge.from);
        }
    }
    nodes
}

#[derive(Default)]
pub(crate) struct RevisionDelta {
    // Removed writers must drain too, but must never be scheduled for rework.
    pub affected: BTreeSet<String>,
    removed: BTreeSet<String>,
    updated_tasks: BTreeSet<String>,
}

impl RevisionDelta {
    pub fn between(previous: &Graph, candidate: &Graph) -> Self {
        Self::indexed(previous, candidate, None)
    }

    pub(super) fn indexed(
        previous: &Graph,
        candidate: &Graph,
        children: Option<&DependencyIndex>,
    ) -> Self {
        let mut delta = Self::default();
        if previous == candidate {
            return delta;
        }
        let old = inputs(previous);
        let new = inputs(candidate);
        let mut pending = Vec::new();
        for (&id, before) in &old {
            match new.get(id) {
                None => {
                    delta.removed.insert(id.to_owned());
                }
                Some(after) if before != after => {
                    if before.task != after.task {
                        delta.updated_tasks.insert(id.to_owned());
                    }
                    pending.push(id);
                }
                _ => {}
            }
        }
        // Walk all changed roots together. A new node is not itself a change
        // root, but can be downstream of one. Feedback never propagates here.
        if !pending.is_empty() {
            delta.affected = match children {
                Some(index) => index.reachable(pending),
                None => DependencyIndex::children(candidate).reachable(pending),
            };
            delta.affected.retain(|id| new.contains_key(id.as_str()));
        }
        delta.affected.extend(delta.removed.iter().cloned());
        delta
    }

    pub fn into_invalidated(mut self) -> BTreeSet<String> {
        for removed in self.removed {
            self.affected.remove(&removed);
        }
        self.affected
    }
}

ir::graph_record! {
    /// Provisional runtime facts for a Planner edit. Re-evaluate at commit.
    #[derive(Clone, Debug)]
    pub struct PlannerRevisionContext {
        pub graph: Graph,
        pub completed_nodes: BTreeSet<String>,
        pub approved: bool,
    }
}

impl PlannerRevisionContext {
    fn completed_delta(&self, graph: &Graph) -> RevisionDelta {
        if self.completed_nodes.is_empty() {
            return RevisionDelta::default();
        }
        let mut delta = RevisionDelta::between(&self.graph, graph);
        delta
            .affected
            .retain(|id| self.completed_nodes.contains(id));
        delta
    }

    pub fn invalidated_completed(&self, graph: &Graph) -> Vec<String> {
        self.completed_delta(graph)
            .into_invalidated()
            .into_iter()
            .collect()
    }

    pub fn invalidated_completed_by_task(&self, graph: &Graph) -> (Vec<String>, Vec<String>) {
        let delta = self.completed_delta(graph);
        delta
            .affected
            .difference(&delta.removed)
            .cloned()
            .partition(|id| delta.updated_tasks.contains(id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revision_drains_removed_writers_and_propagates_over_new_dependencies_only() {
        let mut graph = Graph::default();
        for name in ["root", "left", "right", "join", "removed"] {
            graph.nodes.push(Node {
                isolated_workspace: None,
                id: name.into(),
                task: name.into(),
            });
        }
        for (from, to, feedback) in [
            ("root", "left", false),
            ("root", "right", false),
            ("left", "join", false),
            ("right", "join", false),
            ("join", "root", true),
        ] {
            graph.edges.push(Edge {
                from: from.into(),
                to: to.into(),
                feedback,
            });
        }
        let mut draft = graph.clone();
        draft.edges.reverse();
        assert!(RevisionDelta::between(&graph, &draft).affected.is_empty());
        draft.nodes.pop();
        draft.nodes[1].task = "new left".into();
        draft.nodes[2].task = "new right".into();
        draft.nodes.push(Node {
            isolated_workspace: None,
            id: "new".into(),
            task: "new".into(),
        });
        draft.edges.push(Edge {
            from: "join".into(),
            to: "new".into(),
            feedback: false,
        });
        let delta = RevisionDelta::between(&graph, &draft);
        assert!(delta.affected.contains("removed"));
        assert_eq!(
            delta.into_invalidated().into_iter().collect::<Vec<_>>(),
            ["join", "left", "new", "right"]
        );
    }
}
