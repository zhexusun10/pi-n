import type { RunStarts } from "../conversation/application/runStarts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { graphWorkState } from "../../lib/runPhase";
import { deduceRouteType } from "../../services/executionRoute";
import { useCompileModeHidden } from "../../services/displayPreferences";
import { initialPlannerStream } from "../../services/plannerStream";
import { createPlanningRecovery } from "../../services/planningRecovery";
import type { PlanMode, PlanRouteType, PlanningSummary, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { PlannerQueries } from "../../services/runQueries";

type PlannerInputs = RunContext & Pick<RunForeground, "busy" | "setError"> & {
  starts: Pick<RunStarts, "detach">;
  plannerQueries: PlannerQueries;
};

export function usePlannerSession(state: Snapshot, inputs: PlannerInputs, isInitialViewReady: boolean) {
  const { config, snapshots, starts, plannerQueries, busy, setError, index } = inputs;
  const [goal, setGoal] = useState("");
  const [selected, setSelected] = useState<string>("");
  const [selectedMergerId, setSelectedMergerId] = useState<string>("");
  // A merger card is only meaningful together with its owning node selection.
  useEffect(() => {
    if (!selected) setSelectedMergerId("");
  }, [selected]);
  const [isPlanning, setIsPlanning] = useState(false);
  const [failedPlanning, setFailedPlanning] = useState<PlanningSummary | null>(null);
  const [planningRecovery] = useState(() => createPlanningRecovery(plannerQueries, summary => {
    setFailedPlanning(summary);
    // Show the matched failure in the Planner pane, never in a task log.
    if (summary) setSelected("");
  }));
  // The landing mode is a draft choice, not a saved preference.
  const [draftMode, setPlanMode] = useState<PlanMode>("serial");
  const hideCompileMode = useCompileModeHidden();
  const planMode = hideCompileMode ? "serial" : draftMode;
  useEffect(() => {
    if (hideCompileMode) setPlanMode("serial");
  }, [hideCompileMode]);
  const { active, backendPlanning } = graphWorkState(state);
  const liveWorkRef = useRef(false);
  // A Planner turn can outlive its starting snapshot: a tool result must not
  // replace the committed topology if execution resumed while it streamed.
  liveWorkRef.current = active;
  const directStarting = state.planType === "serial" && state.runId.startsWith("pending-");
  const isAgentWorking = active || directStarting || isPlanning || backendPlanning;

  const [routeHint, setRouteType] = useState<PlanRouteType>("undecided");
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
  const routeType = state.planType ?? routeHint;
  // Preserve output even before the lazy workbench mounts. Only identity
  // changes affect navigation, polling and commands in the application shell.
  const stream = useFrameBatchedStore(initialPlannerStream);
  const { setState: setPlannerStream, queueState: queuePlannerStream } = stream;
  const plannerRunId = useSyncExternalStore(stream.subscribe, () => stream.getSnapshot().runId);
  const transcriptRunId = state.runId || plannerRunId || recoveredPlanning?.runId || failedPlanning?.runId || state.planning?.runId || "";

  const detach = (repository: string) => {
    const scope = planningRecovery.begin(repository);
    starts.detach();
    // A detached SSE request continues on the backend, but cannot replace the
    // newly selected view or leave its old busy/planning flags behind.
    setIsPlanning(false);
    detachPlanningRecovery();
    return scope;
  };

  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef,
    stream, plannerRunId, setPlannerStream, queuePlannerStream,
    active, backendPlanning, plannerRunning, isAgentWorking, transcriptRunId, detach,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
