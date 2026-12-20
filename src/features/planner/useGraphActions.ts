import { useEffect } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { deduceRouteType } from "../../services/executionRoute";
import { runtimeService } from "../../services/runtime";
import { dispatchTiming } from "../../services/turnTiming";
import type { GraphAction } from "../../services/runControls";
import type { Graph, ManualNodeRequest, Snapshot } from "../../types";
import type { RunOperations } from "../conversation/useRunOperations";
import type { PlannerSession } from "./usePlannerSession";

export function useGraphActions(state: Snapshot, planner: PlannerSession, operations: RunOperations) {
  const { config, run, foregroundGeneration, requireRepository, applyForegroundSnapshot, setModal,
    repositoryBlocked, busy, snapshots } = operations;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { routeType, selected, setSelected, setGoal, setRouteType } = planner;
  const control = (action: GraphAction, extra: { node?: string } = {}) => run(async () => {
    const sentAt = performance.now();
    const generation = foregroundGeneration.current;
    const startsWork = ["approve", "resume", "resume_node", "retry_publication"].includes(action) && !!state.runId;
    const workToken = startsWork ? Symbol(action) : null;
    if (workToken) beginLocalWork(workToken, state.runId);
    try {
      if (["approve", "resume", "resume_node", "intervene", "resolve", "retry_publication"].includes(action)) {
        await requireRepository(state.config?.repository || config.repository);
      }
      if (generation !== foregroundGeneration.current) return;
      const runId = state.runId;
      const node = extra.node ?? (selected || (routeType === "serial" ? state.graph.nodes[0]?.id : undefined));
      let snapshot: Snapshot;
      if (action === "resume_node" || action === "resolve") {
        if (!node) return false;
        snapshot = await runtimeService.control(action, { runId, node });
      } else {
        if (action === 'approve') dispatchTiming('node', sentAt)(runId);
        snapshot = await runtimeService.control(action, { runId });
      }
      if (!applyForegroundSnapshot(snapshot, generation)) return false;
      setModal(null);
    } finally {
      if (workToken) endLocalWork(workToken);
    }
  });

  const save = (graph: Graph) => run(async () => {
    const generation = foregroundGeneration.current;
    // An unapproved/rejected graph is still the same conversation. Pass its
    // identity so the backend edits that draft rather than creating a Run.
    const draftRunId = state.runId && !state.approved &&
      (state.phase === "rejected" || state.phase === "awaiting_approval"
        || (state.phase === "completed" && state.graph.nodes.length === 0)) && routeType === "graph"
      ? state.runId : undefined;
    const snapshot = await runtimeService.saveGraph(graph, config, draftRunId, draftRunId ? undefined : state.originalGoal);
    if (!applyForegroundSnapshot(snapshot, generation)) return false;
    const deduced = deduceRouteType(snapshot);
    setRouteType(deduced);
    setGoal(snapshot.originalGoal);
    setModal(null);
    setSelected("");
  });

  const updateUnstartedNodeTask = (
    runId: string,
    node: string,
    oldTask: string,
    task: string,
  ) => run(async () => {
    if (!runId || state.runId !== runId) return false;
    const generation = foregroundGeneration.current;
    const snapshot = await runtimeService.updateUnstartedNodeTask(runId, node, oldTask, task);
    return applyForegroundSnapshot(snapshot, generation);
  });

  const addManualNode = (runId: string, request: ManualNodeRequest) => run(async () => {
    if (!runId || state.runId !== runId) return false;
    const generation = foregroundGeneration.current;
    const snapshot = await runtimeService.addManualNode(runId, request);
    return applyForegroundSnapshot(snapshot, generation);
  });

  useEffect(() => {
    // Only an actual serial route may auto-start. A manually edited Graph IR
    // with a single node named "task" must still wait for explicit approval.
    if (state.planType === "serial" && routeType === "serial" && state.phase === "awaiting_approval" && !busy && !repositoryBlocked) {
      control("approve");
    }
  }, [routeType, state.planType, state.phase, busy, repositoryBlocked]);

  return {
    save, control: useStableCallback(control), addManualNode: useStableCallback(addManualNode),
    updateUnstartedNodeTask: useStableCallback(updateUnstartedNodeTask),
  };
}
