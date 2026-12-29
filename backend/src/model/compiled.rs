//! Compile revisions install their prepared topology only after COMMIT.
//! Replayed graph events follow the same reducer without a prepared result.
//! A checkpoint stores the graph and plan, never the process-local indexes.
use super::Snapshot;
use crate::compiler::CompiledGraph;
use std::sync::Arc;

impl Snapshot {
    pub(crate) fn compiled_graph(&self) -> &CompiledGraph {
        self.compiled_handle()
    }

    pub(crate) fn compiled_handle(&self) -> &Arc<CompiledGraph> {
        let state = self.mode.compile_view();
        state
            .compiled
            .get_or_init(|| CompiledGraph::from_projection(&state.graph, state.plan.clone()))
    }

    pub(crate) fn stage_compiled(&mut self, compiled: Arc<CompiledGraph>) {
        self.mode.compile_mut().compiled = compiled.into();
    }

    pub(super) fn refresh_compiled_graph(&mut self) {
        let state = self.mode.compile_mut();
        // Only graph-changing events reach this comparison. Worker progress
        // and scheduler passes do not hash or compare a whole graph.
        let compiled = state
            .compiled
            .take()
            .filter(|prepared| prepared.graph() == &state.graph)
            .or_else(|| CompiledGraph::compile(&state.graph).ok());
        state.plan = compiled.as_ref().and_then(|value| value.plan()).cloned();
        if let Some(compiled) = compiled {
            state.compiled = compiled.into();
        }
    }
}
