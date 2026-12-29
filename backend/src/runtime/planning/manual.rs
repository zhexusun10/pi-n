//! Preview and commit derive the same insertion from the current graph. A
//! preview grants no write authority. Commit repeats the check under lock.
use super::*;
use crate::compiler::CompiledGraph;

struct Insertion {
    graph: Graph,
    compiled: Arc<CompiledGraph>,
    delta: RevisionDelta,
    completed: Vec<ManualNodeConfirmation>,
}

enum Proposal {
    Ready(Insertion),
    InvalidFeedback(String),
}

impl Runtime {
    pub fn add_manual_node(&mut self, request: ManualNodeRequest) -> Result<(), String> {
        let change = self.manual_node_event(request)?;
        self.commit_graph_change(change, None)?;
        self.retire_after_manual_node();
        Ok(())
    }

    pub(crate) fn retire_after_manual_node(&self) {
        if self.state.approved() && !self.active() {
            let _ = self.retire_idle_workspace_slots();
        }
    }

    pub(crate) fn preview_manual_node(
        &self,
        request: ManualNodeRequest,
    ) -> Result<ManualNodePreview, String> {
        if !request.confirmed_completed.is_empty() {
            return Err("A preview cannot contain confirmations".into());
        }
        let (invalid_feedback, completed) = match self.manual_insertion(request)? {
            Proposal::Ready(change) => (false, change.completed),
            Proposal::InvalidFeedback(_) => (true, Vec::new()),
        };
        Ok(ManualNodePreview {
            run_id: self.state.run_id.clone(),
            event_cursor: self.state.event_cursor(),
            invalid_feedback,
            completed,
        })
    }

    pub(crate) fn manual_node_event(
        &self,
        mut request: ManualNodeRequest,
    ) -> Result<GraphChange, String> {
        let accepted = std::mem::take(&mut request.confirmed_completed);
        let Insertion {
            graph,
            compiled,
            delta,
            completed,
        } = match self.manual_insertion(request)? {
            Proposal::Ready(change) => change,
            Proposal::InvalidFeedback(reason) => return Err(reason),
        };
        // Extra or duplicate evidence cannot stand in for a result that
        // disappeared, moved to another branch or finished after preview.
        let by_id: BTreeMap<_, _> = accepted.iter().map(|c| (&c.id, c)).collect();
        if accepted.len() != completed.len()
            || completed
                .iter()
                .any(|item| by_id.get(&item.id).copied() != Some(item))
        {
            return Err("Completed results changed or require confirmation; review the graph and confirm again".into());
        }
        let config = self.state.mode.compile_view().config.as_ref().ok_or("Missing config")?;
        if !self.state.approved() && self.state.executions.is_empty() {
            return self.draft_change(graph, config.clone(), Some(compiled));
        }
        // Post-review manual insertions retain confirmation and edit history.
        resolve_repository(&self.root, config)?;
        Ok(GraphChange {
            event: EventKind::ManualGraphRevised {
                graph,
                invalidated: delta.into_invalidated().into_iter().collect(),
                source_head: None,
            },
            compiled,
        })
    }

    fn manual_insertion(&self, mut request: ManualNodeRequest) -> Result<Proposal, String> {
        if let Some(blocker) = self.state.manual_node_blocker() {
            return Err(blocker.into());
        }
        if request.feedback {
            if !self
                .state
                .mode.compile_view()
                .config
                .as_ref()
                .is_some_and(|config| config.feedback_enabled)
            {
                return Err("Enable Feedback in Settings before adding a feedback edge".into());
            }
            if request.to.as_deref().unwrap_or("").is_empty() {
                return Err("A feedback edge requires a target node".into());
            }
        }
        request.node.id = request.node.id.trim().to_string();
        let mut graph = self.state.mode.compile_view().graph.clone();
        if let Some(from) = request.from {
            graph.edges.push(Edge {
                from,
                to: request.node.id.clone(),
                feedback: false,
            });
        }
        if let Some(to) = &request.to {
            graph.edges.push(Edge {
                from: request.node.id.clone(),
                to: to.clone(),
                feedback: request.feedback,
            });
        }
        graph.nodes.push(request.node);
        self.normalize_revision_workspaces(&mut graph);
        crate::compiler::transitive_reduce(&mut graph);
        let compiled = match CompiledGraph::compile(&graph) {
            Ok(compiled) => compiled,
            Err(errors) => {
                let invalid_feedback = request.feedback && errors.iter().any(|e| e.code == "E207");
                let reason = errors
                    .iter()
                    .map(|e| format!("{}: {}", e.code, e.message))
                    .collect::<Vec<_>>()
                    .join("\n");
                if invalid_feedback {
                    return Ok(Proposal::InvalidFeedback(reason));
                }
                return Err(reason);
            }
        };
        let delta = compiled.revision_delta(&self.state.mode.compile_view().graph);
        if self.revision_writers(&delta.affected).next().is_some() {
            return Err("Pause or wait for affected running nodes before adding this node".into());
        }
        let mut scope = delta.affected.clone();
        if request.feedback {
            if let Some(to) = &request.to {
                // A future verdict can rerun the target without invalidating
                // it in the insertion itself.
                scope.extend(compiled.downstream(to));
            }
        }
        let completed = self.manual_confirmations(&scope)?;
        Ok(Proposal::Ready(Insertion {
            graph,
            compiled,
            delta,
            completed,
        }))
    }

    fn manual_confirmations(
        &self,
        scope: &BTreeSet<String>,
    ) -> Result<Vec<ManualNodeConfirmation>, String> {
        if scope.is_empty() {
            return Ok(Vec::new());
        }
        // A shared repair may keep the same revision and empty head. The
        // latest completed non-retired writer in dispatch order owns it.
        let retired: BTreeSet<_> = self.state.superseded_execution_ids.iter().collect();
        let mut attempts = BTreeMap::new();
        for execution in &self.state.executions {
            if execution.status == "completed"
                && scope.contains(&execution.node)
                && !retired.contains(&execution.id)
            {
                attempts.insert(&execution.node, &execution.id);
            }
        }
        let mut completed = Vec::new();
        for task in &self.state.mode.compile_view().graph.nodes {
            let name = &task.id;
            if !scope.contains(name) {
                continue;
            }
            let Some(node) = self
                .state
                .nodes
                .get(name)
                .filter(|n| n.status == crate::model::NodePhase::Completed)
            else {
                continue;
            };
            let writer = attempts
                .get(name)
                .copied()
                .ok_or("Completed node has no result to confirm")?;
            completed.push(ManualNodeConfirmation {
                id: name.clone(),
                revision: node.revision,
                head: node.head.clone(),
                execution_id: writer.clone(),
            });
        }
        Ok(completed)
    }
}
