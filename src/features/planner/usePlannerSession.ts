import type { ConversationWorkbench } from "../conversation/useConversationWorkbench";
import { useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { deduceRouteType } from "../../services/executionRoute";
import { initialPlannerStream, stopPlannerStream } from "../../services/plannerStream";
import { createPlanningRecovery, resolvePlannerQueue } from "../../services/planningRecovery";
import type { PlanMode, PlanningSummary, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { PlannerQueries } from "../../services/runQueries";

type PlannerInputs = RunContext & Pick<RunForeground, "busy" | "setError"> & {
  workbench: Pick<ConversationWorkbench, "setGoal" | "setSelected" | "setRouteType" | "active" | "backendPlanning">;
  plannerQueries: PlannerQueries;
};

export function usePlannerSession(state: Snapshot, inputs: PlannerInputs, isInitialViewReady: boolean) {
  const { config, snapshots, plannerQueries, busy, setError, index, workbench } = inputs;
  const { setGoal, setSelected, setRouteType, active, backendPlanning } = workbench;
  const [isPlanning, setIsPlanning] = useState(false);
  const [failedPlanning, setFailedPlanning] = useState<PlanningSummary | null>(null);
  const [planningRecovery] = useState(() => createPlanningRecovery(plannerQueries, summary => {
    setFailedPlanning(summary);
    // Show the matched failure in the Planner pane, never in a task log.
    if (summary) setSelected("");
  }));
  // Planner steer requests whose send was rejected and whose text went back to
  // the composer. Their durable submission must not rebuild the card as a
  // second copy of that draft. The same ID in another Run is unrelated.
  const [rejectedByRun, setRejectedByRun] = useState(() => new Map<string, ReadonlySet<string>>());
  const revertPlannerSteer = (runId: string, id: string) => setRejectedByRun(previous => {
    const ids = previous.get(runId);
    return ids?.has(id) ? previous : new Map(previous).set(runId, new Set(ids).add(id));
  });

  const liveWorkRef = useRef(false);
  // A Planner turn can outlive its starting snapshot: a tool result must not
  // replace the committed topology if execution resumed while it streamed.
  liveWorkRef.current = active;
  const { recoveredPlanning, detachPlanningRecovery } = useStartupPlannerRecovery({
    state, snapshots, plannerQueries, recovery: planningRecovery, repository: config.repository, ready: isInitialViewReady, busy, isPlanning,
    onSelect(snapshot, switched) {
      if (switched) setSelected("");
      setGoal(snapshot.originalGoal);
      setRouteType(deduceRouteType(snapshot));
      index.recordRunToWorkspace(snapshot.runId, config.repository);
    },
    onDiscover(summary) {
      const goal = summary.goal;
      if (goal) setGoal(previous => previous || goal);
      if (summary.planType && summary.planType !== "undecided") setRouteType(summary.planType);
    },
    onAttach(summary) {
      setError("");
      if (summary.runId && summary.runId !== state.runId) setSelected("");
    },
  });
  const plannerRunning = state.planType !== "serial" && (isPlanning || backendPlanning || !!recoveredPlanning || state.planning?.status === "running");
  // Preserve output even before the lazy workbench mounts. Only identity
  // changes affect navigation, polling and commands in the application shell.
  const stream = useFrameBatchedStore(initialPlannerStream);
  const { setState: setPlannerStream, queueState: queuePlannerStream } = stream;
  const plannerRunId = useSyncExternalStore(stream.subscribe, () => stream.getSnapshot().runId);
  const captureStop = () => {
    const scope = planningRecovery.capture();
    return {
      current: () => planningRecovery.current(scope),
      target(view: Snapshot) {
        const target = resolvePlannerQueue(state, { recovered: recoveredPlanning });
        return target && target.planningId === resolvePlannerQueue(view, {})?.planningId ? target : undefined;
      },
      finish() {
        if (!isPlanning) return;
        setIsPlanning(false);
        setPlannerStream(stopPlannerStream);
      },
    };
  };

  const select = (pending?: { runId: string; mode: PlanMode }) => {
    setPlannerStream(pending?.mode === "graph"
      ? { ...initialPlannerStream, runId: pending.runId, stage: "planning", startedAt: Date.now() }
      : initialPlannerStream);
  };

  const detach = (repository: string) => {
    planningRecovery.begin(repository);
    // A detached SSE request continues on the backend, but cannot replace the
    // newly selected view or leave its old busy/planning flags behind.
    setIsPlanning(false);
    detachPlanningRecovery();
  };

  return {
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef,
    stream, plannerRunId, setPlannerStream, queuePlannerStream,
    plannerRunning, captureStop, detach, select,
    revertedPlannerSteers: rejectedByRun.get(state.runId), revertPlannerSteer,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
