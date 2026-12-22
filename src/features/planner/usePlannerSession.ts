import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { graphWorkState } from "../../lib/runPhase";
import { deduceRouteType } from "../../services/executionRoute";
import { useCompileModeHidden } from "../../services/displayPreferences";
import { initialPlannerStream, stopPlannerStream } from "../../services/plannerStream";
import { createPlanningRecovery } from "../../services/planningRecovery";
import { runtimeService } from "../../services/runtime";
import type { PlanMode, PlanRouteType, PlanningSummary, Snapshot } from "../../types";
import type { RunOperations } from "../conversation/useRunOperations";

export function usePlannerSession(state: Snapshot, operations: RunOperations, isInitialViewReady: boolean) {
  const { config, snapshots, busy, setError, foregroundGeneration, planningAbortControllerRef, index } = operations;
  const [goal, setGoal] = useState("");
  const [selected, setSelected] = useState<string>("");
  const [selectedMergerId, setSelectedMergerId] = useState<string>("");
  // A merger card is only meaningful together with its owning node selection.
  useEffect(() => {
    if (!selected) setSelectedMergerId("");
  }, [selected]);
  const [isPlanning, setIsPlanning] = useState(false);
  const [failedPlanning, setFailedPlanning] = useState<PlanningSummary | null>(null);
  const [planningRecovery] = useState(() => createPlanningRecovery(runtimeService, summary => {
    setFailedPlanning(summary);
    // A newer failed attempt is the workspace's current outcome. Loading an
    // older graph must not hide it behind an automatically selected old node.
    if (summary) setSelected("");
  }));
  // The landing mode is a draft choice, not a saved preference.
  const [draftMode, setPlanMode] = useState<PlanMode>("serial");
  const hideCompileMode = useCompileModeHidden();
  const planMode = hideCompileMode ? "serial" : draftMode;
  useEffect(() => {
    if (hideCompileMode) setPlanMode("serial");
  }, [hideCompileMode]);
  const { active, publishing, publicationFailed, backendPlanning } = graphWorkState(state);
  const liveWorkRef = useRef(false);
  // A Planner turn can outlive its starting snapshot: a tool result must not
  // replace the committed topology if execution resumed while it streamed.
  liveWorkRef.current = active || state.phase === "running";
  const isAgentWorking = active || isPlanning || backendPlanning;

  const [routeHint, setRouteType] = useState<PlanRouteType>("undecided");
  const { recoveredPlanning, detachPlanningRecovery } = useStartupPlannerRecovery({
    state, snapshots, recovery: planningRecovery, repository: config.repository, ready: isInitialViewReady, busy, isPlanning,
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
  const plannerRunning = isPlanning || backendPlanning || !!recoveredPlanning || state.planning?.status === "running";
  // A polled/restored snapshot can establish the route without an SSE routed
  // event. Do not leave the workbench stuck on the local initial hint.
  const routeType = routeHint === "undecided" ? deduceRouteType(state) : routeHint;
  // Preserve output even before the lazy workbench mounts. Only identity
  // changes affect navigation, polling and commands in the application shell.
  const stream = useFrameBatchedStore(initialPlannerStream);
  const { setState: setPlannerStream, queueState: queuePlannerStream } = stream;
  const plannerRunId = useSyncExternalStore(stream.subscribe, () => stream.getSnapshot().runId);
  const transcriptRunId = state.runId || plannerRunId || recoveredPlanning?.runId || failedPlanning?.runId || state.planning?.runId || "";

  const detach = (repository: string) => {
    const scope = planningRecovery.begin(repository);
    // A detached SSE request continues on the backend, but cannot replace the
    // newly selected view or leave its old busy/planning flags behind.
    setIsPlanning(false);
    detachPlanningRecovery();
    return scope;
  };

  // A new Run has no addressable service until its stream (or recovered
  // receipt) confirms admission. A pending Stop belongs to that submission
  // even if the user navigates away and starts another conversation.
  const pendingStarts = useRef(new Map<string, { ready: Promise<string | undefined>; stopping: boolean }>());
  const lastStart = useRef(0);
  const beginRun = () => {
    // Sidebar keys retain the provisional timestamp even after promotion.
    lastStart.current = Math.max(Date.now(), lastStart.current + 1);
    const id = `pending-${lastStart.current}`;
    let confirm!: (runId?: string) => void;
    const ready = new Promise<string | undefined>(resolve => { confirm = resolve; });
    pendingStarts.current.set(id, { ready, stopping: false });
    return {
      id, confirm,
      finish() {
        // Release a waiting Stop on rejection, without sending an unscoped RPC.
        confirm();
        pendingStarts.current.delete(id);
      },
    };
  };

  const handleInterrupt = useCallback(async (targetNode?: string, executionId?: string, kind?: "node" | "merger") => {
    const generation = foregroundGeneration.current;
    // Aborting SSE can unlock the composer before the Stop RPC returns. A
    // follow-up in this same Run changes the turn, not the navigation generation.
    const turn = !targetNode && (isPlanning || backendPlanning) ? planningRecovery.capture() : null;
    const controller = planningAbortControllerRef.current;
    let runId = state.runId || plannerRunId || recoveredPlanning?.runId;
    if (!runId) return;
    if (runId.startsWith("pending-")) {
      // Aborting before run_started loses the identity. An unscoped Stop
      // could otherwise cancel a different project's only active Planner.
      const start = pendingStarts.current.get(runId);
      if (!start || start.stopping) return;
      start.stopping = true;
      const admitted = await start.ready;
      if (!admitted || snapshots.isDeleted(admitted)) return;
      runId = admitted;
    }
    if (!targetNode && controller && planningAbortControllerRef.current === controller) {
      controller.abort();
      planningAbortControllerRef.current = null;
    }
    let stopped: Snapshot | undefined;
    try {
      const stoppingPlanner = !targetNode && routeType !== "serial" && (isPlanning || backendPlanning);
      // The Planner conversation owns only its planning turn. Stopping a node
      // conversation still interrupts that node; a run-wide pause remains the
      // topology control. Durable/live recovery can report the Planner without
      // the local stream flag, so include both sources.
      if (kind === "merger" && (!targetNode || !executionId)) return;
      const stoppedSnapshot = kind === "merger" && targetNode && executionId
        ? await runtimeService.control("stop_merger", { runId, node: targetNode, executionId })
        : await runtimeService.control(stoppingPlanner ? "stop_planner" : "stop", {
            runId, node: targetNode, executionId: targetNode ? executionId : undefined,
          });
      if (stoppedSnapshot?.runId === runId && !snapshots.isDeleted(runId)) {
        if (targetNode || routeType === "serial") stopped = stoppedSnapshot;
        if (turn && !planningRecovery.current(turn) && stoppedSnapshot.runId === snapshots.getView().runId) {
          // Reconcile against the current writer rather than publishing an old
          // turn's terminal status over its replacement.
          snapshots.push(stoppedSnapshot.runId);
        } else {
          snapshots.commit(stoppedSnapshot, { holdDraft: !!planningAbortControllerRef.current });
        }
      }
    } catch (e) {
      if (generation === foregroundGeneration.current) {
        console.warn("Stop command failed:", e);
        if (routeType === "serial") {
          snapshots.push(runId);
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    }
    if (turn && generation === foregroundGeneration.current && planningRecovery.current(turn) && isPlanning) {
      setIsPlanning(false);
      setPlannerStream(stopPlannerStream);
    }
    return stopped;
  }, [backendPlanning, isPlanning, routeType, state.runId, plannerRunId, recoveredPlanning?.runId, snapshots, setPlannerStream, planningRecovery,
    foregroundGeneration, planningAbortControllerRef, setError]);

  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef, beginRun,
    stream, plannerRunId, setPlannerStream, queuePlannerStream,
    active, publishing, publicationFailed, backendPlanning, plannerRunning, isAgentWorking, transcriptRunId, detach, handleInterrupt,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
