//! Browser projection of a single observed graph revision. Card IDs belong to
//! the renderer. Only the associated target and execution ID address a writer.
use crate::model::{EventKind, Graph, MergerTarget, Plan, Snapshot};
use serde::Serialize;
use std::collections::{BTreeSet, HashSet};
use ts_rs::TS;

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphView {
    layers: Vec<Vec<String>>,
    #[ts(inline)]
    merger_cards: Vec<MergerCard>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, inline)]
    publication: Option<PublicationLinks>,
}

#[derive(Serialize, TS)]
struct MergerCard {
    id: String,
    target: MergerTarget,
}

#[derive(Serialize, TS)]
struct PublicationLinks {
    producers: Vec<String>,
    consumers: Vec<String>,
    handoff: bool,
}

impl GraphView {
    pub(crate) fn capture(state: &Snapshot, graph: &Graph, plan: Option<&Plan>) -> Option<Self> {
        if !state.is_compile() {
            return None;
        }
        let names: BTreeSet<_> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
        let mut taken: HashSet<String> = names.iter().map(|name| (*name).to_owned()).collect();
        let mut merger_cards = Vec::with_capacity(names.len() + 1);
        let mut reserve = |mut id: String, target| {
            while !taken.insert(id.clone()) {
                id.push('#');
            }
            merger_cards.push(MergerCard { id, target });
        };
        reserve("merger:publication".into(), MergerTarget::Publication);
        for name in &names {
            reserve(
                format!("merger:{name}"),
                MergerTarget::Node((*name).to_owned()),
            );
        }
        // An incomplete preview can be visible before it passes compilation.
        let mut layers = plan
            .map(|p| p.execution_batches.clone())
            .unwrap_or_default();
        let assigned: HashSet<_> = layers.iter().flatten().collect();
        let missing: Vec<_> = graph
            .nodes
            .iter()
            .filter(|n| !assigned.contains(&n.id))
            .map(|n| n.id.clone())
            .collect();
        if !missing.is_empty() {
            layers.push(missing);
        }
        Some(Self {
            layers,
            merger_cards,
            publication: publication_links(state, &names, plan),
        })
    }
}

/// The last delivery can still be visible after its handoff was cleared.
/// Freeze the receipt at the selected Merger's start rather than borrowing
/// the producer heads from a later attempt or from a revised graph.
fn publication_links(
    state: &Snapshot,
    names: &BTreeSet<&str>,
    plan: Option<&Plan>,
) -> Option<PublicationLinks> {
    let merger =
        state.mode.compile_view().mergers.iter().rev().find(|m| {
            m.is_publication_merger() && !state.superseded_execution_ids.contains(&m.id)
        })?;
    let mut heads = None;
    let mut consumers = None;
    if let Some(start) = state.events.iter().rposition(|e| {
        matches!(&e.kind,
        EventKind::MergerStarted { execution } if execution.id == merger.id)
    }) {
        for event in state.events[..start].iter().rev() {
            match &event.kind {
                EventKind::PublicationStarted { heads: frozen, .. } if heads.is_none() => {
                    heads = Some(frozen)
                }
                EventKind::BatchHandoffRequested {
                    consumers: readers, ..
                } => {
                    consumers = Some(readers);
                    break;
                }
                EventKind::PublicationCompleted { .. }
                | EventKind::ExecutionBatchStarted { .. }
                | EventKind::Created { .. } => break,
                _ => {}
            }
        }
    } else {
        heads = state
            .mode
            .compile_view()
            .publication
            .as_ref()
            .map(|p| &p.heads);
        consumers = state
            .mode
            .compile_view()
            .batch_handoff
            .as_ref()
            .map(|h| &h.consumers);
    }
    let mut producers = BTreeSet::new();
    if let Some(heads) = heads.filter(|h| !h.is_empty()) {
        let receipts: HashSet<_> = heads.iter().collect();
        for attempt in &state.executions {
            if attempt
                .after
                .as_ref()
                .is_some_and(|head| receipts.contains(head))
            {
                producers.insert(attempt.node.as_str());
            }
        }
        if producers.is_empty() {
            for (name, node) in &state.nodes {
                if node
                    .head
                    .as_ref()
                    .is_some_and(|head| receipts.contains(head))
                {
                    producers.insert(name.as_str());
                }
            }
        }
    } else if consumers.is_none() {
        if let Some(plan) = plan {
            producers.extend(plan.terminals.iter().map(String::as_str));
        }
    }
    Some(PublicationLinks {
        producers: producers
            .intersection(names)
            .map(|name| (*name).to_owned())
            .collect(),
        consumers: consumers
            .into_iter()
            .flatten()
            .filter(|name| names.contains(name.as_str()))
            .cloned()
            .collect(),
        handoff: consumers.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, Execution, RunState};
    use serde_json::json;

    #[test]
    fn graph_projection_pins_publication_and_reserves_distinct_card_ids() {
        let ids = [
            "planner",
            "merger",
            "merge:join",
            "publication",
            "merger:publication",
            "merger:planner",
        ];
        let graph = Graph {
            nodes: ids
                .iter()
                .map(|id| crate::model::Node {
                    id: id.to_string(),
                    task: "work".into(),
                    isolated_workspace: None,
                })
                .collect(),
            edges: vec![crate::model::Edge {
                from: "planner".into(),
                to: "merger".into(),
                feedback: false,
            }],
        };
        let mut state = Snapshot {
            lifecycle: RunState::fixture("running", true),
            ..Default::default()
        };
        let plan = crate::compiler::compile(&graph, true).unwrap();
        let mut attempt: Execution = serde_json::from_value(json!({
            "id":"producer", "node":"planner", "status":"completed", "sessionId":"pi",
            "revision":1, "attempt":1, "before":"", "after":"recorded", "worktree":"repo", "startedAt":1
        })).unwrap();
        state.executions.push(attempt.clone());
        attempt.id = "helper".into();
        attempt.merger_target = Some(MergerTarget::Publication);
        // The helper's display label deliberately matches the literal task.
        state.mode.compile_mut().mergers.push(attempt.clone());
        state.events = vec![
            EventKind::BatchHandoffRequested {
                recovery_execution_ids: vec![],
                consumers: vec!["merger".into(), "removed".into()],
            },
            EventKind::PublicationStarted {
                repository: "repo".into(),
                heads: vec!["recorded".into()],
            },
            EventKind::MergerStarted { execution: attempt },
            EventKind::PublicationCompleted {
                head: "installed".into(),
            },
            EventKind::PublicationStarted {
                repository: "repo".into(),
                heads: vec!["later".into()],
            },
        ]
        .into_iter()
        .enumerate()
        .map(|(i, kind)| Event {
            kind,
            timestamp: 1,
            sequence: i as i64 + 1,
        })
        .collect();
        let view = GraphView::capture(&state, &graph, Some(&plan)).unwrap();
        let mut used: HashSet<_> = ids.iter().copied().collect();
        assert_eq!(view.merger_cards.len(), ids.len() + 1);
        for card in &view.merger_cards {
            assert!(used.insert(&card.id));
        }
        assert_eq!(view.layers, plan.execution_batches);
        let links = view.publication.unwrap();
        assert!(links.handoff);
        assert_eq!(links.producers, ["planner"]);
        assert_eq!(links.consumers, ["merger"]);
    }
}
