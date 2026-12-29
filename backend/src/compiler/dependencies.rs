//! Directed dependency adjacency. Each compiled revision owns both indexes.
//! Standalone graph tools may also construct a single direction on demand.
use super::{BTreeSet, Graph, HashMap};

#[derive(Debug, Default)]
pub(crate) struct DependencyIndex {
    adjacent: HashMap<String, Vec<String>>,
}

impl DependencyIndex {
    pub fn children(graph: &Graph) -> Self {
        Self::build(graph, |edge| (&edge.from, &edge.to))
    }

    pub fn parents(graph: &Graph) -> Self {
        Self::build(graph, |edge| (&edge.to, &edge.from))
    }

    fn build(graph: &Graph, endpoints: impl Fn(&super::Edge) -> (&str, &str)) -> Self {
        let mut index = Self::default();
        for edge in graph.edges.iter().filter(|edge| !edge.feedback) {
            let (from, to) = endpoints(edge);
            // Preserve graph order for workspace composition and dispatch.
            index.connect(from, to);
        }
        index
    }

    pub(super) fn connect(&mut self, from: &str, to: &str) {
        if let Some(edges) = self.adjacent.get_mut(from) {
            edges.push(to.to_owned());
        } else {
            self.adjacent.insert(from.to_owned(), vec![to.to_owned()]);
        }
    }

    pub fn neighbors(&self, id: &str) -> &[String] {
        self.adjacent.get(id).map_or(&[], Vec::as_slice)
    }

    /// Include the roots, visit each dependency at most once and return stable IDs.
    pub fn reachable<'a>(&'a self, roots: impl IntoIterator<Item = &'a str>) -> BTreeSet<String> {
        let mut pending: Vec<_> = roots.into_iter().collect();
        let mut seen = BTreeSet::new();
        while let Some(id) = pending.pop() {
            if !seen.contains(id) {
                seen.insert(id.to_owned());
                pending.extend(self.neighbors(id).iter().map(String::as_str));
            }
        }
        seen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multi_root_reachability_keeps_input_order_but_never_crosses_feedback() {
        let mut graph = Graph::default();
        for (from, to, feedback) in [
            ("b", "join", false),
            ("a", "join", false),
            ("join", "verify", false),
            ("verify", "b", true),
        ] {
            graph.edges.push(super::super::Edge {
                from: from.into(),
                to: to.into(),
                feedback,
            });
        }
        let parents = DependencyIndex::parents(&graph);
        assert_eq!(parents.neighbors("join"), ["b", "a"]);
        assert_eq!(parents.reachable(["b"]), BTreeSet::from(["b".into()]));
        let children = DependencyIndex::children(&graph);
        assert_eq!(
            children
                .reachable(["a", "join"])
                .into_iter()
                .collect::<Vec<_>>(),
            ["a", "join", "verify"]
        );
    }
}
