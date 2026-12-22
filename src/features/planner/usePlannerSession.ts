import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { graphWorkState } from "../../lib/runPhase";
import { deduceRouteType } from "../../services/executionRoute";
import { useCompileModeHidden } from "../../services/displayPreferences";
import { initialPlannerStream, stopPlannerStream } from "../../services/plannerStream";
import { createPlanningRecovery, resolvePlannerQueue } from "../../services/planningRecovery";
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

  // Before admission even a known Run can still show the previous Planner.
  // Keep each submission addressable through promotion and navigation.
  type Admission = { runId: string; planningId?: string };
  type Start = { ready: Promise<Admission | undefined>; stopping: boolean; mode: PlanMode };
  const pendingStarts = useRef(new Map<string, Start>());
  const lastStart = useRef(0);
  const beginRun = (mode: PlanMode, revisionId?: string) => {
    lastStart.current = Math.max(Date.now(), lastStart.current + 1);
    const key = revisionId || `pending-${lastStart.current}`;
    const starts = pendingStarts.current;
    let resolve!: (owner?: Admission) => void;
    const ready = new Promise<Admission | undefined>(done => { resolve = done; });
    const start: Start = { ready, stopping: false, mode };
    starts.set(key, start);
    let admittedId: string | undefined;
    return {
      provisionalId: revisionId ? undefined : key,
      confirm(runId: string, planningId?: string) {
        if (!admittedId && !revisionId) starts.set(runId, start);
        admittedId = runId;
        if (mode === "serial" || planningId) resolve({ runId, planningId });
      },
      finish() {
        resolve();
        if (starts.get(key) === start) starts.delete(key);
        if (admittedId && starts.get(admittedId) === start) starts.delete(admittedId);
      },
    };
  };

  const handleInterrupt = useCallback(async (targetNode?: string, executionId?: string, kind?: "node" | "merger") => {
    const generation = foregroundGeneration.current;
    const turn = !targetNode ? planningRecovery.capture() : null;
    const controller = planningAbortControllerRef.current;
    let runId = state.runId || plannerRunId || recoveredPlanning?.runId;
    if (!runId) return;
    // A reopened Run takes its identity from its running summary. An old
    // detached request may still be waiting for its final response.
    const start = !targetNode && (isPlanning || runId.startsWith("pending-"))
      ? pendingStarts.current.get(runId) : undefined;
    const direct = (start?.mode ?? routeType) === "serial";
    const stoppingPlanner = !targetNode && !direct;
    let planningId: string | undefined;
    if (start) {
      if (start.stopping) return;
      start.stopping = true;
      const admitted = await start.ready;
      if (!admitted || snapshots.isDeleted(admitted.runId)) return;
      ({ runId, planningId } = admitted);
    } else if (stoppingPlanner) {
      planningId = resolvePlannerQueue(state, { recovered: recoveredPlanning })?.planningId;
    }
    let stopped: Snapshot | undefined;
    try {
      let stoppedSnapshot: Snapshot;
      if (kind === "merger") {
        if (!targetNode || !executionId) return;
        stoppedSnapshot = await runtimeService.control("stop_merger", { runId, node: targetNode, executionId });
      } else if (stoppingPlanner) {
        if (!planningId) {
          snapshots.push(runId);
          return;
        }
        stoppedSnapshot = await runtimeService.control("stop_planner", { runId, planningId });
      } else {
        stoppedSnapshot = await runtimeService.control("stop", { runId, node: targetNode,
          executionId: targetNode ? executionId : state.executions.find(e => e.status === "running")?.id });
      }
      // Keep the stream attached if the service rejects a stale Stop.
      if (turn && controller && planningAbortControllerRef.current === controller && planningRecovery.current(turn)) {
        controller.abort();
        planningAbortControllerRef.current = null;
      }
      if (stoppedSnapshot?.runId === runId && !snapshots.isDeleted(runId)) {
        if (targetNode || direct) stopped = stoppedSnapshot;
        if (turn && !planningRecovery.current(turn) && stoppedSnapshot.runId === snapshots.getView().runId) {
          // Reconcile against the current writer rather than publishing an old
          // turn's terminal status over its replacement.
          snapshots.push(stoppedSnapshot.runId);
        } else {
          snapshots.commit(stoppedSnapshot, { holdDraft: !!planningAbortControllerRef.current });
        }
      }
    } catch (e) {
      if (start) start.stopping = false;
      if (generation === foregroundGeneration.current && (!turn || planningRecovery.current(turn))) {
        snapshots.push(runId);
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    if (turn && generation === foregroundGeneration.current && planningRecovery.current(turn) && isPlanning) {
      setIsPlanning(false);
      setPlannerStream(stopPlannerStream);
    }
    return stopped;
  }, [isPlanning, routeType, state, plannerRunId, recoveredPlanning, snapshots, setPlannerStream, planningRecovery,
    foregroundGeneration, planningAbortControllerRef, setError]);

  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef, beginRun,
    stream, plannerRunId, setPlannerStream, queuePlannerStream,
    active, publishing, publicationFailed, backendPlanning, plannerRunning, isAgentWorking, transcriptRunId, detach, handleInterrupt,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
