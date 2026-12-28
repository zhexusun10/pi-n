//! Dependency order and transitive edges for both strict compilation and
//! automatic reduction. Node indices sort by ID; edge indices retain IR order.
use super::{BTreeMap, BTreeSet, Diagnostic, Graph, HashMap};

pub(super) struct Topology<'a> {
    names: Vec<&'a str>,
    outgoing: Vec<Vec<(usize, usize)>>, // (target node, original edge)
    layers: Vec<Vec<usize>>,
    reviews: BTreeMap<usize, Vec<(usize, usize)>>, // target -> (reviewer, original edge)
}

impl<'a> Topology<'a> {
    /// Both callers have checked node identity and endpoints. Record review
    /// routes separately: they can neither order nodes nor replace dependencies.
    pub(super) fn build(graph: &Graph, names: BTreeSet<&'a str>) -> Result<Self, Diagnostic> {
        let names: Vec<_> = names.into_iter().collect();
        let ids: HashMap<_, _> = names.iter().enumerate().map(|(i, &id)| (id, i)).collect();
        let mut outgoing = vec![Vec::new(); names.len()];
        let mut degree = vec![0usize; names.len()];
        let mut reviews: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (index, edge) in graph.edges.iter().enumerate() {
            let from = ids[edge.from.as_str()];
            let to = ids[edge.to.as_str()];
            if edge.feedback {
                reviews.entry(to).or_default().push((from, index));
            } else {
                outgoing[from].push((to, index));
                degree[to] += 1;
            }
        }
        let mut ready: Vec<_> = (0..names.len()).filter(|&i| degree[i] == 0).collect();
        let mut layers = Vec::new();
        while !ready.is_empty() {
            let mut next = Vec::new();
            for &from in &ready {
                for &(to, _) in &outgoing[from] {
                    degree[to] -= 1;
                    if degree[to] == 0 {
                        next.push(to);
                    }
                }
            }
            layers.push(ready);
            next.sort_unstable();
            ready = next;
        }
        if degree.iter().any(|&d| d != 0) {
            let blocked = |id: &str| degree[ids[id]] != 0;
            return Err(Diagnostic {
                code: "E101".into(),
                message: format!(
                    "Dependency cycle detected. Nodes in or blocked by the cycle: {}. Dependency edges within this unresolved set: {}.",
                    names.iter().copied().filter(|id| blocked(id)).collect::<Vec<_>>().join(", "),
                    graph.edges.iter()
                        .filter(|e| !e.feedback && blocked(&e.from) && blocked(&e.to))
                        .map(|e| format!("{} → {}", e.from, e.to))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                dependency_path: None,
            });
        }
        Ok(Self {
            names,
            outgoing,
            layers,
            reviews,
        })
    }

    pub(super) fn batches(&self) -> Vec<Vec<String>> {
        self.layers
            .iter()
            .map(|layer| layer.iter().map(|&i| self.names[i].to_owned()).collect())
            .collect()
    }

    pub(super) fn terminals(&self) -> Vec<String> {
        self.names
            .iter()
            .enumerate()
            .filter(|(i, _)| self.outgoing[*i].is_empty())
            .map(|(_, &name)| name.to_owned())
            .collect()
    }

    /// A shortcut needs a second outgoing edge and must skip at least one
    /// layer. Propagate up to 64 possible origins at once, retaining only
    /// direct edges with a second path, not two V-by-V reachability matrices.
    pub(super) fn redundant_edges(&self) -> Vec<usize> {
        let mut depth = vec![0; self.names.len()];
        for (layer, nodes) in self.layers.iter().enumerate() {
            for &node in nodes {
                depth[node] = layer;
            }
        }
        let origins: Vec<_> = self
            .layers
            .iter()
            .flatten()
            .copied()
            .filter(|&from| {
                let edges = &self.outgoing[from];
                edges.len() > 1 && edges.iter().any(|&(to, _)| depth[to] > depth[from] + 1)
            })
            .collect();
        let mut redundant = Vec::new();
        self.paths(&origins, |group, _, indirect| {
            for (bit, &from) in group.iter().enumerate() {
                for &(to, edge) in &self.outgoing[from] {
                    if indirect[to] & (1 << bit) != 0 {
                        redundant.push(edge);
                    }
                }
            }
        });
        redundant.sort_unstable();
        redundant
    }

    /// Check all reviewers of a target together. Never expand the W303 text
    /// until we know that neither E207 nor E209 will reject this candidate.
    pub(super) fn invalid_feedback(&self) -> BTreeSet<usize> {
        let mut invalid = BTreeSet::new();
        let targets: Vec<_> = self.reviews.keys().copied().collect();
        self.paths(&targets, |group, direct, indirect| {
            for (bit, target) in group.iter().enumerate() {
                for &(reviewer, edge) in &self.reviews[target] {
                    if (direct[reviewer] | indirect[reviewer]) & (1 << bit) == 0 {
                        invalid.insert(edge);
                    }
                }
            }
        });
        invalid
    }

    /// Render one sorted scope per requested target, then restore edge order.
    /// Keep only the current block of scopes, not a second copy of the output.
    pub(super) fn feedback_reports<T>(
        &self,
        wants: impl Fn(usize) -> bool,
        render: impl Fn(usize, &str) -> T,
    ) -> Vec<T> {
        let targets: Vec<_> = self
            .reviews
            .iter()
            .filter(|(_, routes)| routes.iter().any(|&(_, index)| wants(index)))
            .map(|(&target, _)| target)
            .collect();
        let mut reports = Vec::new();
        self.paths(&targets, |group, direct, indirect| {
            let mut scopes = vec![Vec::new(); group.len()];
            for (i, &name) in self.names.iter().enumerate() {
                let mut bits = direct[i] | indirect[i];
                while bits != 0 {
                    scopes[bits.trailing_zeros() as usize].push(name);
                    bits &= bits - 1;
                }
            }
            for (&target, mut names) in group.iter().zip(scopes) {
                // The dependency closure is strict; invalidation includes its root.
                let root = self.names[target];
                names.insert(names.partition_point(|&id| id < root), root);
                let scope = names.join(", ");
                for &(_, index) in &self.reviews[&target] {
                    if wants(index) {
                        reports.push((index, render(index, &scope)));
                    }
                }
            }
        });
        reports.sort_unstable_by_key(|(index, _)| *index);
        reports.into_iter().map(|(_, report)| report).collect()
    }

    /// For each block, bit i at a node records a one-hop or a multi-hop
    /// dependency path from group[i]. Feedback edges never participate.
    fn paths(&self, origins: &[usize], mut visit: impl FnMut(&[usize], &[u64], &[u64])) {
        if origins.is_empty() {
            return;
        }
        let mut direct = vec![0u64; self.names.len()];
        let mut indirect = vec![0u64; self.names.len()];
        for group in origins.chunks(u64::BITS as usize) {
            direct.fill(0);
            indirect.fill(0);
            for (bit, &from) in group.iter().enumerate() {
                for &(to, _) in &self.outgoing[from] {
                    direct[to] |= 1 << bit;
                }
            }
            // Only a second (or later) hop enters the indirect set. Parents
            // precede children even when the IR lists the edges in reverse.
            for &from in self.layers.iter().flatten() {
                let sources = direct[from] | indirect[from];
                if sources != 0 {
                    for &(to, _) in &self.outgoing[from] {
                        indirect[to] |= sources;
                    }
                }
            }
            visit(group, &direct, &indirect);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::{compile, downstream, transitive_reduce, Edge, Node};

    fn graph(n: usize) -> Graph {
        Graph {
            nodes: (0..n)
                .map(|i| Node {
                    id: format!("n{i}"),
                    task: format!("work {i}"),
                    isolated_workspace: None,
                })
                .collect(),
            edges: Vec::new(),
        }
    }

    fn edge(from: usize, to: usize) -> Edge {
        Edge {
            from: format!("n{from}"),
            to: format!("n{to}"),
            feedback: false,
        }
    }

    #[test]
    fn shortcuts_match_independent_edge_removal_on_all_five_node_forward_edge_subsets() {
        // Every forward edge subset in a fixed, non-lexicographic order.
        let order = [3, 1, 4, 0, 2];
        let mut edges = Vec::new();
        for (i, &from) in order.iter().enumerate() {
            for &to in &order[..i] {
                edges.push(edge(from, to));
            }
        }
        for subset in 0..(1 << edges.len()) {
            let mut g = graph(order.len());
            g.edges = edges
                .iter()
                .enumerate()
                .filter(|(i, _)| subset & (1 << i) != 0)
                .map(|(_, e)| e.clone())
                .collect();
            let expected: Vec<_> = (0..g.edges.len())
                .filter(|&i| {
                    let mut without = g.clone();
                    let removed = without.edges.remove(i);
                    downstream(&without, &removed.from).contains(&removed.to)
                })
                .collect();
            let names = g.nodes.iter().map(|n| n.id.as_str()).collect();
            let dag = Topology::build(&g, names).unwrap();
            assert_eq!(dag.redundant_edges(), expected, "edges: {:?}", g.edges);
        }
    }

    #[test]
    fn reduction_and_diagnostics_keep_ir_order_across_origin_groups() {
        let mut g = graph(140);
        let mut expected = Vec::new();
        for i in (0..136).rev() {
            // Both sinks are two layers down. Only the left branch reaches
            // n138. Adjacent mask groups must not share indirect paths.
            g.edges.push(edge(i, 138));
            g.edges.push(edge(i, if i % 3 == 0 { 136 } else { 137 }));
            if i % 3 == 0 {
                expected.push(vec![format!("n{i}"), "n136".to_owned(), "n138".to_owned()]);
            }
        }
        g.edges.extend([edge(136, 138), edge(137, 139)]);
        g.edges.push(Edge {
            feedback: true,
            ..edge(138, 0)
        });
        let errors = compile(&g, true).unwrap_err();
        assert!(errors.iter().all(|d| d.code == "E209"));
        assert_eq!(
            errors
                .into_iter()
                .map(|d| d.dependency_path.unwrap())
                .collect::<Vec<_>>(),
            expected
        );
        let removed = transitive_reduce(&mut g);
        assert_eq!(
            removed.into_iter().map(|e| e.path).collect::<Vec<_>>(),
            expected
        );
        let plan = compile(&g, true).unwrap();
        assert_eq!(plan.terminals, ["n138", "n139"]);
        assert_eq!(plan.root_nodes.len(), 136);
        assert_eq!(plan.execution_batches[1], ["n136", "n137"]);
        assert_eq!(plan.warnings, ["W303: If <FEEDBACK> is sent from n138 to n0, these nodes will rerun: n0, n136, n138."]);
    }

    #[test]
    fn feedback_reports_match_runtime_scopes_in_edge_order_across_blocks() {
        let mut g = graph(145);
        // More than 64 different targets, plus repeated targets and scopes
        // whose root sorts after a descendant ("n9" after "n10").
        g.edges.extend((0..143).map(|i| edge(i, i + 1)));
        for i in (1..144).rev() {
            g.edges.push(Edge {
                feedback: true,
                ..edge(i, if i % 4 == 0 { 0 } else { i - 1 })
            });
        }
        let expected: Vec<_> = g
            .edges
            .iter()
            .filter(|e| e.feedback)
            .map(|e| {
                let scope = downstream(&g, &e.to)
                    .into_iter()
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "W303: If <FEEDBACK> is sent from {} to {}, these nodes will rerun: {}.",
                    e.from, e.to, scope
                )
            })
            .collect();
        assert_eq!(compile(&g, true).unwrap().warnings, expected);

        // One invalid reviewer of a valid target must not report its peers.
        g.edges.insert(
            0,
            Edge {
                feedback: true,
                ..edge(144, 0)
            },
        );
        g.edges.push(Edge {
            feedback: true,
            ..edge(0, 144)
        });
        let errors = compile(&g, true).unwrap_err();
        assert_eq!(errors.len(), 2);
        assert!(errors.iter().all(|e| e.code == "E207"));
        assert!(errors[0].message.starts_with("Feedback n144 → n0 "));
        assert!(errors[1]
            .message
            .contains("reachable from n144 through dependencies: n144."));
    }

    #[test]
    fn malformed_graphs_keep_their_shortcuts_and_primary_diagnostics() {
        for (bad, code) in [
            (edge(2, 0), "E101"),
            (edge(2, 4), "E204"),
            (edge(1, 1), "E205"),
            (edge(0, 2), "E206"),
        ] {
            let mut g = graph(4);
            g.edges = vec![edge(0, 1), edge(1, 2), edge(0, 2), edge(2, 3), bad];
            let saved = g.clone();
            assert!(transitive_reduce(&mut g).is_empty());
            assert_eq!(g, saved);
            let errors = compile(&g, true).unwrap_err();
            assert_eq!(errors[0].code, code);
            if code == "E101" {
                assert!(errors[0].message.contains("n0, n1, n2, n3"));
            }
        }
    }
}
