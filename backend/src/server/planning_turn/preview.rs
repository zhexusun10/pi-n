//! The graph file remains authoritative until commit. A preview is only
//! safe for batch delivery after its projection is durable.
use super::*;
use std::path::Path;
use crate::snapshot_view::graph::GraphView;

pub(in crate::server) type GraphPreviewCallback = Arc<dyn Fn(&Graph, &GraphView, i64) + Send + Sync>;

#[derive(Clone, Default)]
pub(in crate::server) struct DraftPreview {
    pub review: bool,
    pub callback: Option<GraphPreviewCallback>,
}

impl DraftPreview {
    pub(super) fn project_file(&self, service: &Service, owner: &str, path: &Path) -> bool {
        let candidate = fs::read(path)
            .map_err(|error| error.to_string())
            .and_then(|bytes| {
                serde_json::from_slice::<Graph>(&bytes).map_err(|error| error.to_string())
            });
        self.publish(service, owner, candidate.as_ref().map_err(String::as_str))
    }

    /// Never hold the Run lock during file I/O or a stream callback.
    /// A failed projection must not leave an older preview eligible.
    pub(in crate::server) fn publish(
        &self,
        service: &Service,
        owner: &str,
        candidate: Result<&Graph, &str>,
    ) -> bool {
        self.publish_prepared(service, owner, candidate, None)
    }

    pub(in crate::server) fn publish_prepared(
        &self, service: &Service, owner: &str, candidate: Result<&Graph, &str>,
        prepared: Option<crate::model::Plan>,
    ) -> bool {
        let mut runtime = match service.runtime.lock() {
            Ok(runtime) => runtime,
            Err(error) => {
                eprintln!("[Pi^n] [Planner] Cannot project the draft graph: {error}");
                return false;
            }
        };
        if runtime.state.run_id != owner {
            return false;
        }
        let graph = match candidate {
            Ok(graph) => graph,
            Err(error) => {
                runtime.planner_batch_gate = Default::default();
                eprintln!("[Pi^n] [Planner] Cannot read the draft graph for preview: {error}");
                return false;
            }
        };
        let previous = if self.review {
            &runtime.state.mode.compile_view().review_graph
        } else {
            &runtime.state.mode.compile_view().preview_graph
        };
        if previous.as_ref() != Some(graph) {
            let graph = graph.clone();
            let event = if self.review {
                EventKind::PlannerReviewProgress { graph }
            } else {
                EventKind::PlannerPreviewProgress { graph }
            };
            if let Err(error) = runtime.emit(event) {
                runtime.planner_batch_gate = Default::default();
                eprintln!("[Pi^n] [Planner] Cannot persist the draft graph preview: {error}");
                return false;
            }
        }
        let state = &runtime.state;
        let plan = &state.mode.compile_view().preview_plan;
        if let Some(plan_data) = prepared {
            let _ = plan.set(Some(plan_data));
        }
        if let Some(callback) = &self.callback {
            let plan = plan.get_or_init(|| crate::compiler::compile(graph, false).ok());
            let Some(view) = GraphView::capture(state, graph, plan.as_ref()) else { return false };
            let cursor = state.event_cursor();
            drop(runtime);
            callback(graph, &view, cursor);
        }
        true
    }
}
