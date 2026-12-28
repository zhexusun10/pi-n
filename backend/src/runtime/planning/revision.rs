//! A Planner candidate is normalized and compiled once. Its impact on an
//! active Run is not a lease: re-evaluate against the current writers and
//! publication at commit, including after a scheduling pause.
use super::*;

/// Local liveness hints only. Never treat a worker's return as durable
/// completion. A later successful terminal removes it from the live writer
/// set, and a replacement projection has its own recovery evidence.
#[derive(Default)]
pub(crate) struct RevisionBarrier {
    pub(crate) changed: Arc<std::sync::Condvar>,
    unconfirmed: BTreeSet<String>,
}

impl RevisionBarrier {
    pub(crate) fn notify(&self) {
        self.changed.notify_all();
    }

    pub(in crate::runtime) fn replaced(&mut self) {
        self.unconfirmed.clear();
        self.notify();
    }

    pub(in crate::runtime) fn confirmed(&mut self, id: &str) {
        self.unconfirmed.remove(id);
    }
}

pub(crate) struct RevisionPlan {
    run: String,
    private_enabled: bool,
    graph: Graph,
}

pub(crate) enum RevisionGate {
    Ready(RevisionDelta),
    WaitForPublication,
    PublicationFailed,
    DrainWriters,
    UnconfirmedWriter,
}

pub(crate) enum RevisionPolicy {
    Draft { planning_id: String },
    Edit,
    Review { auto_approve: bool },
}

impl RevisionPlan {
    /// Structural checks need no Runtime lock. The caller already owns the
    /// Run's frozen workspace setting, not a new global setting.
    pub(crate) fn prepare(mut graph: Graph, run: &str, config: &Config) -> Result<Self, String> {
        let private_enabled = config.isolated_workspaces_enabled;
        graph.normalize_workspaces(private_enabled);
        compile(&graph, true)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        Ok(Self { run: run.to_owned(), private_enabled, graph })
    }

    pub(crate) fn gate(&self, runtime: &Runtime) -> Result<RevisionGate, String> {
        let state = &runtime.state;
        let config = state.config.as_ref().ok_or("Missing config")?;
        if self.run != state.run_id || self.private_enabled != config.isolated_workspaces_enabled {
            return Err("Run or workspace policy changed during graph revision".into());
        }
        if state.approved && state.phase.owns_publication() {
            return Ok(if state.phase.publishing() {
                RevisionGate::WaitForPublication
            } else {
                RevisionGate::PublicationFailed
            });
        }
        runtime.validate_feedback_revision(&self.graph)?;
        runtime.validate_published_nodes(&self.graph)?;
        let delta = RevisionDelta::between(&state.graph, &self.graph);
        if state.approved {
            let mut writers = runtime.revision_writers(&delta.affected).peekable();
            let lost = &runtime.revision_barrier.unconfirmed;
            if writers.peek().is_some() {
                if !lost.is_empty() && writers.any(|writer| lost.contains(&writer.id)) {
                    return Ok(RevisionGate::UnconfirmedWriter);
                }
                return Ok(RevisionGate::DrainWriters);
            }
        }
        Ok(RevisionGate::Ready(delta))
    }

    /// Only this assessment, under the final Run lock, authorizes the event
    /// batch. The approval decision and invalidations use the very same delta.
    pub(crate) fn commit(
        self,
        runtime: &mut Runtime,
        planning: PlanningSummary,
        policy: RevisionPolicy,
    ) -> Result<(), String> {
        let approved = runtime.state.approved;
        if approved && runtime.result_writer_active() {
            return Err("Wait for the published result to finish before revising the graph".into());
        }
        if approved && runtime.is_serial() {
            return Err("Wait for active executions/publication before revising the approved graph".into());
        }
        let delta = match self.gate(runtime)? {
            RevisionGate::Ready(delta) => delta,
            RevisionGate::WaitForPublication | RevisionGate::PublicationFailed => {
                return Err("Wait for active executions/publication before revising the approved graph".into());
            }
            RevisionGate::DrainWriters | RevisionGate::UnconfirmedWriter => {
                return Err("Wait for affected running nodes or mergers before revising the graph".into());
            }
        };
        resolve_repository(&runtime.root, runtime.state.config.as_ref().ok_or("Missing config")?)?;
        let graph = self.graph;
        let planning_id = match &policy {
            RevisionPolicy::Draft { planning_id } if !approved => planning_id.clone(),
            _ => planning.planning_id.clone(),
        };
        let review = match policy {
            RevisionPolicy::Review { auto_approve } if approved => {
                let rework = graph.nodes.iter().any(|node| {
                    delta.affected.contains(&node.id)
                        || runtime.state.nodes.get(&node.id).is_none_or(|state| state.status != "completed")
                });
                Some(EventKind::PlannerReviewFinished {
                    planning: planning.clone(),
                    approval_required: !auto_approve && rework,
                })
            }
            _ => None,
        };
        let invalidated = if !approved && runtime.state.executions.is_empty() {
            Vec::new()
        } else {
            delta.into_invalidated().into_iter().collect()
        };
        let mut events = vec![EventKind::GraphRevised {
            graph: (graph != runtime.state.graph).then_some(graph),
            planning_id,
            planning,
            invalidated,
            source_head: None,
        }];
        events.extend(review);
        runtime.emit_outputs(events)?;
        if approved && runtime.state.approved && !runtime.active() {
            let _ = runtime.retire_idle_workspace_slots();
        }
        Ok(())
    }
}

impl Runtime {
    pub(in crate::runtime) fn mark_unconfirmed_writer(&mut self, id: &str) {
        // Errors after a terminal committed (e.g. a settings sync), and
        // stale returns from other attempts, cannot fence a new revision.
        if self.state.executions.iter().chain(&self.state.mergers)
            .any(|writer| writer.id == id && writer.status == "running")
        {
            self.revision_barrier.unconfirmed.insert(id.to_owned());
            self.revision_barrier.notify();
        }
    }

    pub fn update_draft_graph(
        &mut self,
        graph: Graph,
        planning_id: String,
        planning: PlanningSummary,
    ) -> Result<(), String> {
        self.plan_revision(graph)?.commit(self, planning, RevisionPolicy::Draft { planning_id })
    }

    pub fn revise_graph(&mut self, graph: Graph, planning: PlanningSummary) -> Result<(), String> {
        if !self.state.approved {
            return Err("Wait for active executions/publication before revising the approved graph".into());
        }
        self.plan_revision(graph)?.commit(self, planning, RevisionPolicy::Edit)
    }

    fn plan_revision(&self, graph: Graph) -> Result<RevisionPlan, String> {
        let config = self.state.config.as_ref().ok_or("Missing config")?;
        RevisionPlan::prepare(graph, &self.state.run_id, config)
    }
}
