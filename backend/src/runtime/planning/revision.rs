//! A Planner candidate is normalized and compiled once. Its impact on an
//! active Run is not a lease: re-evaluate against the current writers and
//! publication at commit, including after a scheduling pause.
use super::*;

pub(crate) struct RevisionPlan {
    run: String,
    private_enabled: bool,
    compiled: Arc<CompiledGraph>,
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
    #[cfg(test)]
    pub(crate) fn prepare(graph: Graph, run: &str, config: &Config) -> Result<Self, String> {
        Self::prepare_from(graph, run, config, None)
    }

    /// Structural checks need no Runtime lock. The caller already owns the
    /// Run's frozen workspace setting, not a new global setting.
    pub(crate) fn prepare_from(
        mut graph: Graph,
        run: &str,
        config: &Config,
        previous: Option<&Arc<CompiledGraph>>,
    ) -> Result<Self, String> {
        let private_enabled = config.isolated_workspaces_enabled;
        graph.normalize_workspaces(private_enabled);
        let compiled = CompiledGraph::for_revision(&graph, previous)
            .map_err(|errors| serde_json::to_string(&errors).unwrap_or_default())?;
        Ok(Self { run: run.to_owned(), private_enabled, compiled })
    }

    pub(crate) fn gate(&self, runtime: &Runtime) -> Result<RevisionGate, String> {
        let state = &runtime.state;
        if !matches!(state.entry, RunEntry::Compile { .. }) {
            return Err("A revision requires a Compile Run".into());
        }
        let config = state.mode.compile_view().config.as_ref().ok_or("Missing config")?;
        if self.run != state.run_id || self.private_enabled != config.isolated_workspaces_enabled {
            return Err("Run or workspace policy changed during graph revision".into());
        }
        if state.approved() && state.phase.owns_publication() {
            return Ok(if state.phase.publishing() {
                RevisionGate::WaitForPublication
            } else {
                RevisionGate::PublicationFailed
            });
        }
        runtime.validate_feedback_revision(self.compiled.graph())?;
        runtime.validate_published_nodes(self.compiled.graph())?;
        let delta = self.compiled.revision_delta(&state.mode.compile_view().graph);
        if state.approved() {
            let mut writers = runtime.revision_writers(&delta.affected).peekable();
            let lost = &runtime.unconfirmed_writers;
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
        let approved = runtime.state.approved();
        if approved && runtime.result_writer_active() {
            return Err("Wait for the published result to finish before revising the graph".into());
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
        resolve_repository(&runtime.root, runtime.state.mode.compile_view().config.as_ref().ok_or("Missing config")?)?;
        let graph = self.compiled.graph();
        let planning_id = match &policy {
            RevisionPolicy::Draft { planning_id } if !approved => planning_id.clone(),
            _ => planning.planning_id.clone(),
        };
        let review = match policy {
            RevisionPolicy::Review { auto_approve } if approved => {
                let rework = graph.nodes.iter().any(|node| {
                    delta.affected.contains(&node.id)
                        || runtime.state.nodes.get(&node.id).is_none_or(|state| state.status != crate::model::NodePhase::Completed)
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
        let changed = graph != &runtime.state.mode.compile_view().graph;
        let mut events = vec![EventKind::GraphRevised {
            graph: changed.then(|| graph.clone()),
            planning_id,
            planning,
            invalidated,
            source_head: None,
        }];
        events.extend(review);
        runtime.commit_batch_with_options(events, None, crate::store::CommitOptions {
            compiled: changed.then_some(self.compiled),
            ..Default::default()
        })?;
        if approved && runtime.state.approved() && !runtime.active() {
            let _ = runtime.retire_idle_workspace_slots();
        }
        Ok(())
    }
}

impl Runtime {
    pub(in crate::runtime) fn mark_unconfirmed_writer(&mut self, id: &str) {
        // Errors after a terminal committed (e.g. a settings sync), and
        // stale returns from other attempts, cannot fence a new revision.
        if self.state.executions.iter().chain(&self.state.mode.compile_view().mergers)
            .any(|writer| writer.id == id && writer.status == "running")
        {
            self.unconfirmed_writers.insert(id.to_owned());
            self.changes.notify();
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
        if !self.state.approved() {
            return Err("Wait for active executions/publication before revising the approved graph".into());
        }
        self.plan_revision(graph)?.commit(self, planning, RevisionPolicy::Edit)
    }

    fn plan_revision(&self, graph: Graph) -> Result<RevisionPlan, String> {
        let config = self.state.mode.compile_view().config.as_ref().ok_or("Missing config")?;
        RevisionPlan::prepare_from(graph, &self.state.run_id, config, Some(self.state.compiled_handle()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::dag::decide_pending;

    #[test]
    fn compiled_graph_is_installed_once_per_commit_and_reused_by_scheduler_and_clones() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("repo");
        fs::create_dir(&source).unwrap();
        let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
        let config: Config = serde_json::from_value(serde_json::json!({
            "repository": source, "model": "test/model", "feedbackEnabled": true,
        })).unwrap();
        let graph: Graph = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"a","task":"first"}, {"id":"b","task":"second"}],
            "edges": [{"from":"a","to":"b","feedback":false}]
        })).unwrap();
        let first_build = CompiledGraph::builds();
        runtime.create(graph, config.clone()).unwrap();
        let previous = runtime.state.clone();
        let old = previous.compiled_graph();
        assert!(std::ptr::eq(old, runtime.state.compiled_graph()));
        assert_eq!(CompiledGraph::builds(), first_build + 1);
        assert_eq!(old.terminals(), ["b"]);
        let same = runtime.plan_revision(old.graph().clone()).unwrap();
        assert!(std::ptr::eq(old, same.compiled.as_ref()));
        assert_eq!(CompiledGraph::builds(), first_build + 1);

        let mut changed = old.graph().clone();
        changed.nodes.push(Node { id: "review".into(), task: "verify".into(), isolated_workspace: None });
        for (from, to, feedback) in [("b", "review", false), ("review", "a", true)] {
            changed.edges.push(Edge { from: from.into(), to: to.into(), feedback });
        }
        let prepare = || RevisionPlan::prepare(changed.clone(), &previous.run_id, &config).unwrap();
        let policy = || RevisionPolicy::Draft { planning_id: "revision".into() };
        let summary = || PlanningSummary { planning_id: "revision".into(), ..Default::default() };
        let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_plan BEFORE INSERT ON events WHEN NEW.kind='graph_revised'
            BEGIN SELECT RAISE(ABORT,'reject graph'); END;").unwrap();
        let rejected = prepare().commit(&mut runtime, summary(), policy()).unwrap_err();
        assert!(rejected.contains("reject graph"), "{rejected}");
        assert!(std::ptr::eq(old, runtime.state.compiled_graph()));
        assert_eq!(runtime.state.event_cursor(), previous.event_cursor());
        db.execute_batch("DROP TRIGGER reject_plan").unwrap();

        let revision = prepare();
        let prepared = revision.compiled.clone();
        let builds = CompiledGraph::builds();
        revision.commit(&mut runtime, summary(), policy()).unwrap();
        let installed = runtime.state.compiled_graph();
        assert!(std::ptr::eq(prepared.as_ref(), installed));
        assert_eq!(old.terminals(), ["b"]);
        assert_eq!(installed.parents("review"), ["b"]);
        assert_eq!(installed.children("review"), Vec::<String>::new());
        assert_eq!(installed.layer("review"), Some(2));
        assert_eq!(installed.terminals(), ["review"]);
        assert_eq!(installed.feedback_target("review"), Some("a"));
        for _ in 0..8 {
            let decision = decide_pending(&runtime.state, &[], 2);
            assert_eq!(decision.ready.len(), 1);
            assert_eq!(decision.ready[0].id, "a");
            assert!(decide_pending(&runtime.state, &["review"], 2).ready.is_empty());
        }
        assert_eq!(CompiledGraph::builds(), builds, "commit and dispatch must reuse the prepared plan");
        runtime.store.check_replay_cuts(&runtime.state, |cut, replay| {
            let restored = replay.compiled_graph();
            assert_eq!(restored.graph(), installed.graph(), "checkpoint {cut}");
            assert_eq!(restored.plan(), installed.plan(), "checkpoint {cut}");
            assert_eq!(restored.parents("review"), installed.parents("review"));
            assert_eq!(restored.feedback_target("review"), Some("a"));
            assert_eq!(restored.layer("review"), Some(2));
        });
    }
}
