use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

mod dependencies;
mod ir;
mod revision;
mod topology;
use topology::Topology;
pub use ir::{Edge, Graph, Node, Plan};
pub(crate) use dependencies::DependencyIndex;
pub use revision::PlannerRevisionContext;
pub(crate) use revision::RevisionDelta;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Diagnostic {
    pub code: String,
    pub message: String,
    // E209 evidence lets callers distinguish an existing redundant edge from
    // a rejected addition without parsing node ids out of diagnostic prose.
    #[serde(
        default,
        rename = "dependencyPath",
        skip_serializing_if = "Option::is_none"
    )]
    pub dependency_path: Option<Vec<String>>,
}

// Advisory facts, not rendered messages, define identity across two candidates.
// No session history is involved: a resolved warning can reappear on a later edit.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Advisory<'a> {
    DuplicateTask { task: &'a str, nodes: Vec<&'a str> },
    MissingFeedback { node: &'a str },
}

impl Advisory<'_> {
    fn code(&self) -> &'static str {
        match self {
            Self::DuplicateTask { .. } => "W301",
            Self::MissingFeedback { .. } => "W302",
        }
    }

    fn message(&self, multiline: bool) -> String {
        match self {
            Self::DuplicateTask { nodes, .. } if multiline => format!(
                "{} nodes have identical task text; they may duplicate work. Confirm that this is intentional.\n- {}",
                nodes.len(), nodes.join("\n- ")
            ),
            Self::DuplicateTask { nodes, .. } => format!(
                "Nodes {} have identical task text; they may duplicate work. Confirm that this is intentional.",
                nodes.join(", ")
            ),
            Self::MissingFeedback { node } => format!(
                "{node} mentions <FEEDBACK> but has no outgoing feedback edge; the marker cannot send feedback."
            ),
        }
    }
}

fn advisories(graph: &Graph) -> Vec<Advisory<'_>> {
    // Compare literal task text, not inferred intent or overlapping file paths.
    let mut task_nodes: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for node in &graph.nodes {
        task_nodes.entry(&node.task).or_default().insert(&node.id);
    }
    let mut warnings: Vec<_> = task_nodes
        .into_iter()
        .filter(|(_, nodes)| nodes.len() > 1)
        .map(|(task, nodes)| Advisory::DuplicateTask {
            task,
            nodes: nodes.into_iter().collect(),
        })
        .collect();
    for node in &graph.nodes {
        if node.task.contains("<FEEDBACK>")
            && !graph
                .edges
                .iter()
                .any(|edge| edge.feedback && edge.from == node.id)
        {
            warnings.push(Advisory::MissingFeedback { node: &node.id });
        }
    }
    warnings
}

/// Planner-only projection. Full Plan warnings and all blocking diagnostics stay
/// unchanged. Compare the saved candidate, not the runtime's committed graph.
pub fn changed_advisories(before: &Graph, after: &Graph) -> Vec<Diagnostic> {
    let previous: BTreeSet<_> = advisories(before).into_iter().collect();
    advisories(after)
        .into_iter()
        .filter(|warning| !previous.contains(warning))
        .map(|warning| Diagnostic {
            code: warning.code().into(),
            message: warning.message(true),
            dependency_path: None,
        })
        .collect()
}

pub fn downstream(graph: &Graph, start: &str) -> BTreeSet<String> {
    DependencyIndex::children(graph).reachable([start])
}

/// Both entry points must check the same endpoints before indexing the DAG.
/// Reduction stops at the first error; compilation reports all in IR order.
fn edge_errors<'a>(
    graph: &'a Graph,
    names: &'a BTreeSet<&'a str>,
) -> impl Iterator<Item = (&'static str, String)> + 'a {
    let mut pairs = HashSet::new();
    graph.edges.iter().flat_map(move |edge| {
        let from = edge.from.as_str();
        let to = edge.to.as_str();
        let unknown = (!names.contains(from) || !names.contains(to)).then(|| {
            let missing = [from, to].into_iter()
                .filter(|id| !names.contains(*id))
                .collect::<Vec<_>>().join(", ");
            let existing = names.iter().copied().collect::<Vec<_>>().join(", ");
            ("E204", format!(
                "Unknown endpoint in {from} → {to}. Missing: {missing}. Existing nodes: {existing}."
            ))
        });
        let repeated = !pairs.insert((from, to));
        [
            unknown,
            (from == to).then(|| ("E205", format!("Self edge is not allowed: {from}"))),
            repeated.then(|| ("E206", format!("Duplicate edge: {from} → {to}"))),
        ].into_iter().flatten()
    })
}

/// Lexicographic traversal makes shortest-path evidence stable across IR orderings.
fn dependency_adjacency(graph: &Graph) -> BTreeMap<&str, BTreeSet<&str>> {
    let mut adjacent: BTreeMap<_, BTreeSet<_>> = BTreeMap::new();
    for edge in graph.edges.iter().filter(|edge| !edge.feedback) {
        adjacent.entry(edge.from.as_str()).or_default().insert(edge.to.as_str());
    }
    adjacent
}

fn alternate_dependency_path(
    adj: &BTreeMap<&str, BTreeSet<&str>>,
    from: &str,
    to: &str,
) -> Option<Vec<String>> {
    let mut queue = VecDeque::from([from]);
    let mut previous = BTreeMap::<&str, Option<&str>>::from([(from, None)]);
    while let Some(name) = queue.pop_front() {
        let Some(neighbors) = adj.get(name) else {
            continue;
        };
        for &next in neighbors {
            if name == from && next == to {
                continue;
            }
            if previous.contains_key(next) {
                continue;
            }
            previous.insert(next, Some(name));
            if next == to {
                let mut path = vec![next.to_string()];
                let mut cur = next;
                while let Some(Some(parent)) = previous.get(cur) {
                    path.push((*parent).to_string());
                    cur = *parent;
                }
                path.reverse();
                return Some(path);
            }
            queue.push_back(next);
        }
    }
    None
}

/// Graph node IDs may contain any text. Worktree directories and Git refs use
/// a deterministic, safe path component: portable IDs map to themselves;
/// everything else becomes a bounded slug plus a short content hash.
pub fn node_id(name: &str) -> String {
    if is_portable_node_id(name) {
        return name.to_string();
    }
    let mut slug = String::new();
    let mut separator = false;
    for character in name.chars() {
        if character.is_ascii_alphanumeric() {
            slug.push(character.to_ascii_lowercase());
            separator = false;
        } else if !separator && !slug.is_empty() {
            slug.push('-');
            separator = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.len() > 24 {
        slug.truncate(24);
        while slug.ends_with('-') {
            slug.pop();
        }
    }
    if slug.is_empty() {
        slug.push_str("node");
    }
    // A dotted hash is an extension on Windows: CON.<hash> is still a
    // device name. Escape the stem before adding the deterministic suffix.
    if is_windows_reserved_name(&slug) {
        slug.push_str("-node");
    }
    let digest = git2::Oid::hash_object(git2::ObjectType::Blob, name.as_bytes())
        .map(|oid| oid.to_string())
        .unwrap_or_else(|_| "0000000000000000000000000000000000000000".into());
    let short = digest.get(..12).unwrap_or(digest.as_str());
    format!("{slug}.{short}")
}

fn is_windows_reserved_name(name: &str) -> bool {
    let device = name.split('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        device.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) || ((device.starts_with("com") || device.starts_with("lpt"))
        && device.chars().count() == 4
        && device.ends_with(['1', '2', '3', '4', '5', '6', '7', '8', '9']))
}

fn is_portable_node_id(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        && !is_windows_reserved_name(name)
}

/// Runtime-state constraint surfaced at the Planner tool boundary: nodes
/// writing source, being published or already delivered may be reworked (a task change
/// invalidates and re-runs them) but not removed. Graph structure
/// alone cannot express this, so the caller supplies the run's unremovable
/// node IDs and a missing one is reported as an actionable diagnostic
/// instead of failing the whole commit inside Runtime.
pub fn unremovable_node_diagnostics(graph: &Graph, unremovable: &[String]) -> Vec<Diagnostic> {
    unremovable
        .iter()
        .filter(|name| !graph.nodes.iter().any(|node| &node.id == *name))
        .map(|name| Diagnostic {
            code: "E210".into(),
            message: format!(
                "Cannot remove node '{name}' because it is writing to source or its results are being published or already published.",
            ),
            dependency_path: None,
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrunedEdge {
    pub from: String,
    pub to: String,
    pub path: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeEdit {
    pub id: String,
    #[serde(default)]
    pub task: Option<String>,
    #[serde(default, rename = "isolatedWorkspace", skip_serializing_if = "Option::is_none")]
    pub isolated_workspace: Option<bool>,
    #[serde(default)]
    pub delete: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeEdit {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub feedback: Option<bool>,
    #[serde(default)]
    pub delete: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphPatch {
    #[serde(default)]
    pub nodes: Vec<NodeEdit>,
    #[serde(default)]
    pub edges: Vec<EdgeEdit>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AppliedGraphPatch {
    pub summary: String,
    pub notes: Vec<String>,
    pub removed_incident_edges: Vec<Edge>,
    pub pruned_edges: Vec<PrunedEdge>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionImpact {
    #[serde(rename = "rerunCount")]
    pub rerun_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CompileContextOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<Plan>,
    pub diagnostics: Vec<Diagnostic>,
    #[serde(
        rename = "mutationWarnings",
        skip_serializing_if = "Option::is_none"
    )]
    pub mutation_warnings: Option<Vec<Diagnostic>>,
    #[serde(
        rename = "revisionImpact",
        skip_serializing_if = "Option::is_none"
    )]
    pub revision_impact: Option<RevisionImpact>,
}

/// Remove direct dependency edges already implied by an indirect dependency
/// path in a valid dependency DAG, returning each pruned edge together with
/// its deterministic shortest remaining path.
///
/// Leaves `graph` untouched and returns an empty list if `graph` has duplicate
/// nodes, invalid endpoints, self/duplicate edges, or a dependency cycle so
/// `compile` can report those primary diagnostics directly.
pub fn transitive_reduce(graph: &mut Graph) -> Vec<PrunedEdge> {
    let names: BTreeSet<_> = graph.nodes.iter().map(|node| node.id.as_str()).collect();
    if names.len() != graph.nodes.len() || edge_errors(graph, &names).next().is_some() {
        return Vec::new();
    }
    let Ok(topology) = Topology::build(graph, names) else {
        return Vec::new();
    };
    let redundant_indices = topology.redundant_edges();
    if redundant_indices.is_empty() {
        return Vec::new();
    }
    let redundant_set: HashSet<usize> = redundant_indices.into_iter().collect();
    let mut removed = Vec::with_capacity(redundant_set.len());
    let mut kept = Vec::with_capacity(graph.edges.len() - redundant_set.len());
    for (index, edge) in std::mem::take(&mut graph.edges).into_iter().enumerate() {
        if redundant_set.contains(&index) {
            removed.push((edge.from, edge.to));
        } else {
            kept.push(edge);
        }
    }
    graph.edges = kept;
    let kept_adj = dependency_adjacency(graph);
    removed
        .into_iter()
        .map(|(from, to)| {
            let path = alternate_dependency_path(&kept_adj, &from, &to)
                .unwrap_or_else(|| vec![from.clone(), to.clone()]);
            PrunedEdge { from, to, path }
        })
        .collect()
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("{value:?}"))
}

fn duplicate_target_diagnostics(label: &str, targets: impl IntoIterator<Item = String>) -> Vec<Diagnostic> {
    let mut seen = HashSet::new();
    let mut duplicate_set = HashSet::new();
    let mut duplicates = Vec::new();
    for target in targets {
        if !seen.insert(target.clone()) && duplicate_set.insert(target.clone()) {
            duplicates.push(target);
        }
    }
    duplicates
        .into_iter()
        .map(|target| Diagnostic {
            code: "duplicate-target".into(),
            message: format!(
                "Duplicate {label} target {target}. Include each target only once per batch."
            ),
            dependency_path: None,
        })
        .collect()
}

/// Apply an `edit_graph` batch patch to `graph` and perform transitive
/// reduction in-place. Returns either the structured local summary/notes or
/// pre-compilation rejection diagnostics.
pub fn apply_graph_patch(
    graph: &mut Graph,
    patch: &GraphPatch,
    feedback_enabled: bool,
) -> Result<AppliedGraphPatch, Vec<Diagnostic>> {
    let mut duplicates = duplicate_target_diagnostics(
        "node",
        patch.nodes.iter().map(|edit| json_string(&edit.id)),
    );
    duplicates.extend(duplicate_target_diagnostics(
        "edge",
        patch.edges.iter().map(|edit| {
            serde_json::to_string(&(&edit.from, &edit.to))
                .unwrap_or_else(|_| format!("[{},{}]", json_string(&edit.from), json_string(&edit.to)))
        }),
    ));
    if !duplicates.is_empty() {
        return Err(duplicates);
    }

    let mut missing = Vec::new();
    for edit in &patch.nodes {
        if edit.delete && !graph.nodes.iter().any(|node| node.id == edit.id) {
            missing.push(Diagnostic {
                code: "not-found".into(),
                message: format!(
                    "Node {} does not exist; nothing to delete.",
                    json_string(&edit.id)
                ),
                dependency_path: None,
            });
        }
    }
    // Resolve deletion targets against the saved graph before cascades.
    // When Feedback is disabled, retained feedback edges are hidden from
    // read_graph and must not be silently deleted or overwritten.
    for edit in &patch.edges {
        let existing = graph
            .edges
            .iter()
            .find(|edge| edge.from == edit.from && edge.to == edit.to);
        if edit.delete {
            if existing.is_none_or(|edge| !feedback_enabled && edge.feedback) {
                missing.push(Diagnostic {
                    code: "not-found".into(),
                    message: format!(
                        "Edge {} → {} does not exist; nothing to delete.",
                        json_string(&edit.from),
                        json_string(&edit.to)
                    ),
                    dependency_path: None,
                });
            }
        } else if !feedback_enabled && edit.feedback == Some(true) {
            missing.push(Diagnostic {
                code: "feedback-disabled".into(),
                message: "Feedback routes are disabled for this Run. Enable Feedback in Settings before creating a new Run with feedback edges. The graph is unchanged.".into(),
                dependency_path: None,
            });
        } else if !feedback_enabled && existing.is_some_and(|edge| edge.feedback) {
            missing.push(Diagnostic {
                code: "retained-constraint".into(),
                message: format!(
                    "Edge {} → {} conflicts with a retained graph constraint and cannot be replaced here. Ask the user to repair the graph in the Graph IR editor. The graph is unchanged.",
                    json_string(&edit.from),
                    json_string(&edit.to)
                ),
                dependency_path: None,
            });
        }
    }
    if !missing.is_empty() {
        return Err(missing);
    }

    let mut summaries = Vec::new();
    for edit in patch.edges.iter().filter(|edit| edit.delete) {
        graph
            .edges
            .retain(|edge| !(edge.from == edit.from && edge.to == edit.to));
        summaries.push(format!(
            "Successfully deleted edge {} → {}.",
            json_string(&edit.from),
            json_string(&edit.to)
        ));
    }

    let mut removed_incident_edges = Vec::new();
    for edit in &patch.nodes {
        let existing = graph.nodes.iter().position(|node| node.id == edit.id);
        if edit.delete {
            graph.nodes.remove(existing.expect("validated deletion target"));
            let mut kept_edges = Vec::with_capacity(graph.edges.len());
            for edge in std::mem::take(&mut graph.edges) {
                if edge.from == edit.id || edge.to == edit.id {
                    removed_incident_edges.push(edge);
                } else {
                    kept_edges.push(edge);
                }
            }
            graph.edges = kept_edges;
            summaries.push(format!("Successfully deleted node {}.", json_string(&edit.id)));
        } else {
            let task = edit.task.clone().unwrap_or_default();
            if let Some(index) = existing {
                let node = &mut graph.nodes[index];
                if let Some(task) = &edit.task {
                    node.task = task.clone();
                }
                if edit.isolated_workspace.is_some() {
                    node.isolated_workspace = edit.isolated_workspace;
                }
            } else {
                graph.nodes.push(Node {
                    id: edit.id.clone(),
                    task,
                    isolated_workspace: edit.isolated_workspace,
                });
            }
            summaries.push(format!(
                "Successfully {} node {}.",
                if existing.is_some() { "updated" } else { "created" },
                json_string(&edit.id)
            ));
        }
    }

    for edit in patch.edges.iter().filter(|edit| !edit.delete) {
        let label = format!("{} → {}", json_string(&edit.from), json_string(&edit.to));
        let feedback = if feedback_enabled {
            edit.feedback.unwrap_or(false)
        } else {
            false
        };
        let existing_feedback = graph
            .edges
            .iter()
            .find(|edge| edge.from == edit.from && edge.to == edit.to)
            .map(|edge| edge.feedback);
        match existing_feedback {
            Some(prev) if prev == feedback => {
                summaries.push(format!(
                    "Edge {label} already exists with these settings; no change."
                ));
            }
            Some(prev) => {
                graph
                    .edges
                    .retain(|edge| !(edge.from == edit.from && edge.to == edit.to));
                graph.edges.push(Edge {
                    from: edit.from.clone(),
                    to: edit.to.clone(),
                    feedback,
                });
                if feedback_enabled {
                    summaries.push(format!(
                        "Successfully updated edge {label} (feedback: {prev} → {feedback})."
                    ));
                } else {
                    summaries.push(format!("Successfully updated edge {label}."));
                }
            }
            None => {
                graph.edges.push(Edge {
                    from: edit.from.clone(),
                    to: edit.to.clone(),
                    feedback,
                });
                summaries.push(format!(
                    "Successfully created edge {label}{}.",
                    if feedback_enabled && feedback {
                        " (feedback)"
                    } else {
                        ""
                    }
                ));
            }
        }
    }

    let pruned_edges = transitive_reduce(graph);
    let visible_removals: Vec<&Edge> = removed_incident_edges
        .iter()
        .filter(|edge| feedback_enabled || !edge.feedback)
        .collect();
    let mut notes = Vec::new();
    if !visible_removals.is_empty() {
        let count = visible_removals.len();
        notes.push(format!(
            "Removed {count} incident {}:",
            if count == 1 { "edge" } else { "edges" }
        ));
        for edge in visible_removals {
            notes.push(format!(
                "{} → {}{}",
                edge.from,
                edge.to,
                if edge.feedback { " (feedback)" } else { "" }
            ));
        }
    }
    if !pruned_edges.is_empty() {
        let count = pruned_edges.len();
        notes.push(format!(
            "Auto-removed {count} redundant direct {} (already provided by indirect {}):",
            if count == 1 { "dependency" } else { "dependencies" },
            if count == 1 { "path" } else { "paths" }
        ));
        for edge in &pruned_edges {
            notes.push(format!(
                "{} → {} (via {})",
                edge.from,
                edge.to,
                edge.path.join(" → ")
            ));
        }
    }

    let single_pruned_edge = patch.nodes.is_empty()
        && patch.edges.len() == 1
        && !patch.edges[0].delete
        && !patch.edges[0].feedback.unwrap_or(false)
        && pruned_edges
            .iter()
            .any(|edge| edge.from == patch.edges[0].from && edge.to == patch.edges[0].to);
    let summary = if single_pruned_edge {
        format!(
            "Edit succeeded; redundant direct {} automatically removed.",
            if pruned_edges.len() == 1 {
                "dependency was"
            } else {
                "dependencies were"
            }
        )
    } else if summaries.len() == 1 {
        summaries.into_iter().next().unwrap()
    } else {
        format!(
            "Successfully applied {} node edit(s) and {} edge edit(s).",
            patch.nodes.len(),
            patch.edges.len()
        )
    };

    Ok(AppliedGraphPatch {
        summary,
        notes,
        removed_incident_edges,
        pruned_edges,
    })
}

/// Compile a candidate graph with runtime context (unremovable published nodes,
/// advisory diffs against `previous`, and `W304` revision rerun impact).
/// Shared between `--compile` CLI mode and the internal Planner RPC.
pub fn compile_with_context(
    graph: &Graph,
    previous: Option<&Graph>,
    final_check: bool,
    unremovable: &[String],
    revision: Option<&PlannerRevisionContext>,
) -> CompileContextOutput {
    let unremovable_diagnostics = unremovable_node_diagnostics(graph, unremovable);
    match compile(graph, final_check) {
        Ok(mut plan) => {
            if !unremovable_diagnostics.is_empty() {
                return CompileContextOutput {
                    plan: None,
                    diagnostics: unremovable_diagnostics,
                    mutation_warnings: None,
                    revision_impact: None,
                };
            }
            let mut mutation_warnings = previous.map(|before| changed_advisories(before, graph));
            let mut revision_impact = None;
            if let Some(revision) = revision {
                let (updated_tasks, original_tasks) = revision.invalidated_completed_by_task(graph);
                let count = updated_tasks.len() + original_tasks.len();
                if count > 0 {
                    revision_impact = Some(RevisionImpact { rerun_count: count });
                    let noun = if count == 1 { "node" } else { "nodes" };
                    let groups = [
                        (
                            "Tasks changed; rerun these nodes with their updated tasks",
                            updated_tasks,
                        ),
                        (
                            "Graph changes affect these nodes; after their dependencies complete, they will rerun their original tasks using the latest workspace, incorporating workspaces passed down by their dependencies",
                            original_tasks,
                        ),
                    ]
                    .into_iter()
                    .filter(|(_, nodes)| !nodes.is_empty())
                    .map(|(reason, nodes)| {
                        let nodes = nodes
                            .iter()
                            .map(|id| format!("{id:?}"))
                            .collect::<Vec<_>>()
                            .join("\n- ");
                        format!("{reason}:\n- {nodes}")
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                    let message = format!(
                        "Current draft will invalidate and rerun {count} finished {noun} since:\n{groups}"
                    );
                    plan.warnings.push(format!("W304: {message}"));
                    if let Some(warnings) = &mut mutation_warnings {
                        warnings.insert(
                            0,
                            Diagnostic {
                                code: "W304".into(),
                                message,
                                dependency_path: None,
                            },
                        );
                    }
                }
            }
            CompileContextOutput {
                plan: Some(plan),
                diagnostics: Vec::new(),
                mutation_warnings,
                revision_impact,
            }
        }
        Err(mut diagnostics) => {
            diagnostics.extend(unremovable_diagnostics);
            CompileContextOutput {
                plan: None,
                diagnostics,
                mutation_warnings: None,
                revision_impact: None,
            }
        }
    }
}

pub fn compile(graph: &Graph, _final_check: bool) -> Result<Plan, Vec<Diagnostic>> {
    compile_for_route(graph, None)
}

impl Graph {
    /// A task-only edit cannot change topology. Check the same task invariant
    /// as a full compile before stopping a writer or cutting its conversation.
    pub(crate) fn validate_task(&self, id: &str, task: &str, plan_type: Option<&str>) -> Result<(), String> {
        // Direct validates text or images at admission. Its images need not
        // be present in the graph, including when editing the opening turn.
        if !task.trim().is_empty() || (plan_type == Some("serial")
            && matches!(self.nodes.as_slice(), [node] if node.id == "task" && node.id == id))
        {
            return Ok(());
        }
        Err(format!(
            "Node '{id}' has an empty task. Each node must have a non-empty task description that will be passed to the executor."
        ))
    }
}

pub(crate) fn compile_for_route(
    graph: &Graph,
    plan_type: Option<&str>,
) -> Result<Plan, Vec<Diagnostic>> {
    let mut errors = Vec::new();
    let mut add = |code: &str, message: String| {
        errors.push(Diagnostic {
            code: code.into(),
            message,
            dependency_path: None,
        })
    };
    let mut names = BTreeSet::new();
    let mut folded_names = BTreeMap::new();
    for node in &graph.nodes {
        if node.id.is_empty() {
            add("E201", "Node id must not be empty".into());
        }
        if !names.insert(node.id.as_str()) {
            add("E202", format!("Duplicate node: {}", node.id));
        } else if let Some(previous) = folded_names.insert(node.id.to_lowercase(), node.id.as_str())
        {
            add("E202", format!(
                "Node ids '{previous}' and '{}' differ only by case and would collide on case-insensitive filesystems",
                node.id
            ));
        }
        if let Err(message) = graph.validate_task(&node.id, &node.task, plan_type) {
            add("E203", message);
        }
    }
    for (code, message) in edge_errors(graph, &names) {
        add(code, message);
    }
    let mut feedback_targets: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for edge in graph.edges.iter().filter(|edge| edge.feedback) {
        feedback_targets
            .entry(&edge.from)
            .or_default()
            .insert(&edge.to);
    }
    for (source, targets) in feedback_targets
        .into_iter()
        .filter(|(_, targets)| targets.len() > 1)
    {
        add(
            "E208",
            format!(
                "Feedback source {source} has multiple targets: {}. A feedback verdict does not identify a target, so each source may have at most one feedback target. Consider restructuring feedback ownership rather than merely dropping routes: possible approaches include separate feedback sources for independent workstreams or a shared owner responsible for reworking the combined result. Choose what fits the task, and check that node tasks remain consistent with the resulting feedback routes.",
                targets.into_iter().collect::<Vec<_>>().join(", ")
            ),
        );
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let topology = Topology::build(graph, names).map_err(|error| vec![error])?;
    let invalid = topology.invalid_feedback();
    if !invalid.is_empty() {
        return Err(topology.feedback_reports(|index| invalid.contains(&index), |index, scope| {
            let edge = &graph.edges[index];
            Diagnostic {
                code: "E207".into(),
                message: format!(
                    "Feedback {} → {} requires a dependency path from {} to {}. Nodes currently reachable from {} through dependencies: {}. Feedback does not provide execution ordering.",
                    edge.from, edge.to, edge.to, edge.from, edge.to, scope
                ),
                dependency_path: None,
            }
        }));
    }
    let redundant_edges = topology.redundant_edges();
    if !redundant_edges.is_empty() {
        let dep_adj = dependency_adjacency(graph);
        for index in redundant_edges {
            let edge = &graph.edges[index];
            if let Some(path) = alternate_dependency_path(&dep_adj, &edge.from, &edge.to) {
                errors.push(Diagnostic {
                    code: "E209".into(),
                    message: format!(
                        "Redundant dependency {} → {}. Remove this direct edge: {} already provides execution ordering and carries upstream workspace results to {}.",
                        edge.from, edge.to, path.join(" → "), edge.to
                    ),
                    dependency_path: Some(path),
                });
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let mut warnings: Vec<_> = advisories(graph)
        .into_iter()
        .map(|warning| format!("{}: {}", warning.code(), warning.message(false)))
        .collect();
    warnings.extend(topology.feedback_reports(|_| true, |index, scope| {
        let edge = &graph.edges[index];
        format!(
            "W303: If <FEEDBACK> is sent from {} to {}, these nodes will rerun: {}.",
            edge.from, edge.to, scope
        )
    }));
    let batches = topology.batches();
    let roots = batches.first().cloned().unwrap_or_default();
    let terminals = topology.terminals();
    Ok(Plan {
        execution_batches: batches,
        root_nodes: roots,
        terminals,
        warnings,
    })
}

#[cfg(test)]
mod node_id_tests {
    use super::*;

    #[test]
    fn windows_device_names_never_become_git_ref_components() {
        let temp = tempfile::tempdir().unwrap();
        for name in [
            "CON", "con", "NUL", "COM1", "lpt9", "AUX", "PRN", "CONIN$", "CONOUT$", "con...",
            "NUL ", "COM1!",
        ] {
            let id = node_id(name);
            assert_ne!(id, name);
            assert!(
                !is_windows_reserved_name(&id),
                "{name:?} produced a reserved component: {id}"
            );
            // Windows rejects reserved device stems even with a .hash suffix.
            // Exercise real paths, not just the shape of the generated string.
            let directory = temp.path().join(&id);
            std::fs::create_dir(&directory).unwrap();
            std::fs::write(directory.join("marker"), name).unwrap();
            assert_eq!(
                std::fs::read_to_string(directory.join("marker")).unwrap(),
                name
            );
        }
        assert_eq!(node_id("worker"), "worker");
    }

    #[test]
    fn case_only_node_names_are_rejected_for_portable_refs() {
        let graph = Graph {
            nodes: vec![
                Node {
                    isolated_workspace: None,
                    id: "Worker".into(),
                    task: "one".into(),
                },
                Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "two".into(),
                },
            ],
            edges: vec![],
        };
        let errors = compile(&graph, true).unwrap_err();
        assert!(errors
            .iter()
            .any(|error| error.code == "E202" && error.message.contains("differ only by case")));
    }

    #[test]
    fn bitset_reachability_and_transitive_reduce_handle_multiword_dags() {
        // 80-node chain (>64 bits -> exercises multi-word BitSet reachability)
        // plus long-range redundant shortcuts and a valid feedback edge.
        let mut graph = Graph {
            nodes: (0..80)
                .map(|i| Node {
                    isolated_workspace: None,
                    id: format!("n{i:02}"),
                    task: format!("task {i}"),
                })
                .collect(),
            edges: (0..79)
                .map(|i| Edge {
                    from: format!("n{i:02}"),
                    to: format!("n{:02}", i + 1),
                    feedback: false,
                })
                .collect(),
        };
        graph.edges.push(Edge {
            from: "n00".into(),
            to: "n79".into(),
            feedback: false,
        });
        graph.edges.push(Edge {
            from: "n10".into(),
            to: "n65".into(),
            feedback: false,
        });
        graph.edges.push(Edge {
            from: "n79".into(),
            to: "n00".into(),
            feedback: true,
        });

        let errors = compile(&graph, true).unwrap_err();
        let redundant: Vec<_> = errors.iter().filter(|d| d.code == "E209").collect();
        assert_eq!(redundant.len(), 2);

        let pruned = transitive_reduce(&mut graph);
        assert_eq!(pruned.len(), 2);
        assert_eq!(pruned[0].from, "n00");
        assert_eq!(pruned[0].to, "n79");
        assert_eq!(pruned[0].path.len(), 80);
        assert_eq!(pruned[1].from, "n10");
        assert_eq!(pruned[1].to, "n65");
        assert_eq!(pruned[1].path.len(), 56);

        let plan = compile(&graph, true).unwrap();
        assert_eq!(plan.execution_batches.len(), 80);
        assert!(plan.warnings.iter().any(|w| w.starts_with("W303:") && w.contains("n79")));
    }

    #[test]
    fn apply_graph_patch_prunes_redundant_edges_and_protects_hidden_feedback() {
        let mut graph = Graph {
            nodes: vec![
                Node { isolated_workspace: None, id: "a".into(), task: "A".into() },
                Node { isolated_workspace: None, id: "b".into(), task: "B".into() },
            ],
            edges: vec![
                Edge { from: "a".into(), to: "b".into(), feedback: false },
                Edge { from: "b".into(), to: "a".into(), feedback: true },
            ],
        };
        // Reasserting the first node must not manufacture a graph revision.
        let before = graph.clone();
        apply_graph_patch(&mut graph, &GraphPatch {
            nodes: vec![NodeEdit { isolated_workspace: None, id: "a".into(), task: Some("A".into()), delete: false }],
            edges: vec![],
        }, true).unwrap();
        assert_eq!(graph, before);

        // Workspace-only edits preserve the existing task.
        apply_graph_patch(&mut graph, &GraphPatch {
            nodes: vec![NodeEdit { isolated_workspace: Some(true), id: "a".into(), task: None, delete: false }],
            edges: vec![],
        }, true).unwrap();
        assert_eq!(graph.nodes[0].task, "A");
        assert_eq!(graph.nodes[0].isolated_workspace, Some(true));

        // With feedback disabled, deleting or overwriting hidden feedback fails.
        let err = apply_graph_patch(
            &mut graph,
            &GraphPatch {
                nodes: vec![],
                edges: vec![EdgeEdit {
                    from: "b".into(),
                    to: "a".into(),
                    feedback: None,
                    delete: true,
                }],
            },
            false,
        )
        .unwrap_err();
        assert_eq!(err[0].code, "not-found");

        let err = apply_graph_patch(
            &mut graph,
            &GraphPatch {
                nodes: vec![],
                edges: vec![EdgeEdit {
                    from: "b".into(),
                    to: "a".into(),
                    feedback: None,
                    delete: false,
                }],
            },
            false,
        )
        .unwrap_err();
        assert_eq!(err[0].code, "retained-constraint");

        // Adding middle node and a -> middle -> b automatically prunes a -> b.
        let applied = apply_graph_patch(
            &mut graph,
            &GraphPatch {
                nodes: vec![NodeEdit {
                    isolated_workspace: None,
                    id: "mid".into(),
                    task: Some("M".into()),
                    delete: false,
                }],
                edges: vec![
                    EdgeEdit { from: "a".into(), to: "mid".into(), feedback: None, delete: false },
                    EdgeEdit { from: "mid".into(), to: "b".into(), feedback: None, delete: false },
                ],
            },
            false,
        )
        .unwrap();
        assert_eq!(applied.pruned_edges.len(), 1);
        assert_eq!(applied.pruned_edges[0].path, vec!["a", "mid", "b"]);
        assert!(graph.edges.iter().any(|e| e.feedback && e.from == "b" && e.to == "a"));
        assert!(!graph.edges.iter().any(|e| !e.feedback && e.from == "a" && e.to == "b"));
        assert!(compile(&graph, false).is_ok());
    }
}
