import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { canDispatchFrom, permissionSource } from "../../lib/runCapabilities";
import { graphWorkState } from "../../lib/runPhase";
import { deduceRouteType } from "../../services/executionRoute";
import { useCompileModeHidden } from "../../services/displayPreferences";
import { directStopTarget } from "../../services/runControls";
import { initialPlannerStream, stopPlannerStream } from "../../services/plannerStream";
import { createPlanningRecovery, resolvePlannerQueue } from "../../services/planningRecovery";
import type { PlanMode, PlanRouteType, PlanningSummary, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { ConversationPort } from "../../services/conversationCommands";
import type { PlannerQueries } from "../../services/runQueries";

type PlannerInputs = RunContext & Pick<RunForeground, "busy" | "setError" | "foregroundGeneration"> & {
  conversation: Pick<ConversationPort, "control">;
  plannerQueries: PlannerQueries;
};

export function usePlannerSession(state: Snapshot, inputs: PlannerInputs, isInitialViewReady: boolean) {
  const { config, snapshots, conversation, plannerQueries, busy, setError, foregroundGeneration, index } = inputs;
  const attached = useRef<AbortController | null>(null);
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
    attached.current = null;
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
    const controller = new AbortController();
    return {
      provisionalId: revisionId ? undefined : key,
      attach() {
        attached.current = controller;
        return controller.signal;
      },
      confirm(runId: string, planningId?: string) {
        if (!admittedId && !revisionId) starts.set(runId, start);
        admittedId = runId;
        if (mode === "serial" || planningId) resolve({ runId, planningId });
      },
      finish() {
        if (attached.current === controller) attached.current = null;
        resolve();
        if (starts.get(key) === start) starts.delete(key);
        if (admittedId && starts.get(admittedId) === start) starts.delete(admittedId);
      },
    };
  };

  const handleInterrupt = useCallback(async (targetNode?: string, executionId?: string, kind?: "node" | "merger") => {
    const generation = foregroundGeneration.current;
    const turn = !targetNode ? planningRecovery.capture() : null;
    const controller = attached.current;
    let runId = state.runId || plannerRunId || recoveredPlanning?.runId;
    if (!runId || !canDispatchFrom(permissionSource(state), snapshots.getView())) return;
    // A reopened Run takes its identity from its running summary. An old
    // detached request may still be waiting for its final response.
    const start = !targetNode && (isPlanning || runId.startsWith("pending-"))
      ? pendingStarts.current.get(runId) : undefined;
    const direct = (start?.mode ?? routeType) === "serial";
    const stoppingPlanner = !targetNode && !direct;
    const stopTarget = targetNode ? { node: targetNode, executionId } : directStopTarget(state);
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
        stoppedSnapshot = await conversation.control("stop_merger", { runId, node: targetNode, executionId });
      } else if (stoppingPlanner) {
        if (!planningId) {
          snapshots.push(runId);
          return;
        }
        stoppedSnapshot = await conversation.control("stop_planner", { runId, planningId });
      } else {
        stoppedSnapshot = await conversation.control("stop", { runId, ...stopTarget });
      }
      // Keep the stream attached if the service rejects a stale Stop.
      if (turn && controller && attached.current === controller && planningRecovery.current(turn)) {
        attached.current = null;
        controller.abort();
      }
      if (stoppedSnapshot?.runId === runId && !snapshots.isDeleted(runId)) {
        if (targetNode || direct) stopped = stoppedSnapshot;
        if (turn && !planningRecovery.current(turn) && stoppedSnapshot.runId === snapshots.getView().runId) {
          // Reconcile against the current writer rather than publishing an old
          // turn's terminal status over its replacement.
          snapshots.push(stoppedSnapshot.runId);
        } else {
          snapshots.commit(stoppedSnapshot, { holdDraft: !!attached.current });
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
  }, [conversation, isPlanning, routeType, state, plannerRunId, recoveredPlanning, snapshots, setPlannerStream, planningRecovery,
    foregroundGeneration, setError]);

  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef, beginRun,
    stream, plannerRunId, setPlannerStream, queuePlannerStream, hasAttachedRequest: () => attached.current !== null,
    active, publishing, publicationFailed, backendPlanning, plannerRunning, isAgentWorking, transcriptRunId, detach, handleInterrupt,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
