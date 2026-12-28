//! The graph file remains authoritative until commit. A preview is only
//! safe for batch delivery after its projection is durable.
use super::*;
use std::path::Path;

pub(in crate::server) type GraphPreviewCallback = Arc<dyn Fn(&Graph) + Send + Sync>;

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
            &runtime.state.review_graph
        } else {
            &runtime.state.preview_graph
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
        drop(runtime);
        if let Some(callback) = &self.callback {
            callback(graph);
        }
        true
    }
}
