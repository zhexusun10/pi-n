//! Borrow one direction of a graph for the duration of a decision. No cache to
//! invalidate on draft edits, rollback or checkpoint replay.
use super::{BTreeSet, Graph, HashMap};

pub(crate) struct DependencyIndex<'g> {
    adjacent: HashMap<&'g str, Vec<&'g str>>,
}

impl<'g> DependencyIndex<'g> {
    pub fn children(graph: &'g Graph) -> Self {
        Self::build(graph, |edge| (&edge.from, &edge.to))
    }

    pub fn parents(graph: &'g Graph) -> Self {
        Self::build(graph, |edge| (&edge.to, &edge.from))
    }

    fn build(graph: &'g Graph, endpoints: impl Fn(&'g super::Edge) -> (&'g str, &'g str)) -> Self {
        let mut adjacent: HashMap<_, Vec<_>> = HashMap::new();
        for edge in graph.edges.iter().filter(|edge| !edge.feedback) {
            let (from, to) = endpoints(edge);
            // Preserve graph order for workspace composition and dispatch.
            adjacent.entry(from).or_default().push(to);
        }
        Self { adjacent }
    }

    pub fn neighbors(&self, id: &str) -> &[&'g str] {
        self.adjacent.get(id).map_or(&[], Vec::as_slice)
    }

    /// Include the roots, visit each dependency at most once and return stable IDs.
    pub fn reachable<'a>(&'a self, roots: impl IntoIterator<Item = &'a str>) -> BTreeSet<String> {
        let mut pending: Vec<_> = roots.into_iter().collect();
        let mut seen = BTreeSet::new();
        while let Some(id) = pending.pop() {
            if !seen.contains(id) {
                seen.insert(id.to_owned());
                pending.extend_from_slice(self.neighbors(id));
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
