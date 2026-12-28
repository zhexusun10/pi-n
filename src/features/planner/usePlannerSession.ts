import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFrameBatchedStore } from "../../hooks/useFrameBatchedState";
import { useStartupPlannerRecovery } from "../../hooks/useStartupPlannerRecovery";
import { canDispatchFrom, captureDecision, currentObservation } from "../../lib/runCapabilities";
import { graphWorkState } from "../../lib/runPhase";
import { deduceRouteType } from "../../services/executionRoute";
import { useCompileModeHidden } from "../../services/displayPreferences";
import { directStopTarget, openingStop } from "../../services/runControls";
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
  // Leaving a view releases its stream, not the operation or its receipt.
  const observer = useRef<AbortController | null>(null);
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
    observer.current?.abort();
    observer.current = null;
    // A detached SSE request continues on the backend, but cannot replace the
    // newly selected view or leave its old busy/planning flags behind.
    setIsPlanning(false);
    detachPlanningRecovery();
    return scope;
  };

  // Before admission even a known Run can still show the previous Planner.
  // Keep each submission addressable through promotion and navigation.
  type Admission = { runId: string; planningId?: string };
  type Start = { ready: Promise<Admission | undefined>; stopping?: Promise<void>; mode: PlanMode };
  const pendingStarts = useRef(new Map<string, Start>());
  const lastStart = useRef(0);
  // Home can reserve a stable rendering key without registering a request or Stop target.
  const nextProvisionalId = () => {
    lastStart.current = Math.max(Date.now(), lastStart.current + 1);
    return `pending-${lastStart.current}`;
  };
  const beginRun = (mode: PlanMode, revisionId?: string, previewId?: string) => {
    const key = revisionId || previewId || nextProvisionalId();
    const starts = pendingStarts.current;
    let resolve!: (owner?: Admission) => void;
    const ready = new Promise<Admission | undefined>(done => { resolve = done; });
    const start: Start = { ready, mode };
    starts.set(key, start);
    let admittedId: string | undefined;
    const controller = new AbortController();
    const observation = new AbortController();
    return {
      detached: observation.signal,
      provisionalId: revisionId ? undefined : key,
      stopping: () => start.stopping,
      // Completion can arrive in the same packet as admission. Do not
      // hand the live stream to log recovery in the middle of a Stop.
      settleStop() {
        resolve(); // a completed stream cannot later acquire a missing attempt
        return start.stopping;
      },
      attach() {
        attached.current = controller;
        observer.current = observation;
        return controller.signal;
      },
      confirm(runId: string, planningId?: string) {
        if (!admittedId && !revisionId) starts.set(runId, start);
        admittedId = runId;
        if (mode === "serial" || planningId) resolve({ runId, planningId });
      },
      finish() {
        if (attached.current === controller) attached.current = null;
        if (observer.current === observation) observer.current = null;
        resolve();
        if (starts.get(key) === start) starts.delete(key);
        if (admittedId && starts.get(admittedId) === start) starts.delete(admittedId);
      },
    };
  };

  const generation = foregroundGeneration.current;
  const observed = captureDecision(state, generation);
  const pending = isPlanning || state.runId.startsWith("pending-") ? pendingStarts.current.get(state.runId) : undefined;
  const handleInterrupt = useCallback(async (targetNode?: string, executionId?: string, kind?: "node" | "merger") => {
    if (generation !== foregroundGeneration.current) return;
    const turn = !targetNode ? planningRecovery.capture() : null;
    const controller = attached.current;
    let runId = state.runId;
    if (!runId || snapshots.getView().runId !== runId || snapshots.isDeleted(runId)) return;
    // A reopened Run takes its identity from its running summary. An old
    // detached request may still be waiting for its final response.
    const start = !targetNode ? pending : undefined;
    if (start && pendingStarts.current.get(runId) !== start) return;
    const direct = (start?.mode ?? routeType) === "serial";
    const stoppingPlanner = !targetNode && !direct;
    let stopped: Snapshot | undefined;
    let settleStop: (() => void) | undefined;
    try {
      let stoppedSnapshot: Snapshot;
      const since = snapshots.capture();
      if (start) {
        // Cancellation of an already submitted opening is part of that
        // operation, even if its own receipt arrives after navigation.
        if (start.stopping) return;
        start.stopping = new Promise<void>(resolve => { settleStop = resolve; });
        const admitted = await start.ready;
        if (!admitted || snapshots.isDeleted(admitted.runId) || !snapshots.connected(since)) return;
        if (start.mode === "graph" && !runId.startsWith("pending-") && admitted.runId !== runId) return;
        const stop = openingStop(start.mode, admitted);
        if (!stop) return;
        runId = admitted.runId;
        stoppedSnapshot = await conversation.control(stop.action, stop.fields);
      } else {
        const view = snapshots.getView();
        if (!canDispatchFrom(observed, view, foregroundGeneration.current) || !currentObservation(view, snapshots.latest(runId))) return;
        if (targetNode) {
          const attempts = kind === "merger" ? view.mergers : view.executions;
          const writer = attempts?.filter(item => item.node === targetNode).at(-1);
          if (!executionId || writer?.id !== executionId || writer.status !== "running" || writer.completedAt != null) return;
          const fields = { runId, node: targetNode, executionId };
          stoppedSnapshot = kind === "merger" ? await conversation.control("stop_merger", fields)
            : await conversation.control("stop", fields);
        } else if (stoppingPlanner) {
          const target = resolvePlannerQueue(state, { recovered: recoveredPlanning });
          if (!target || target.planningId !== resolvePlannerQueue(view, {})?.planningId) return;
          stoppedSnapshot = await conversation.control("stop_planner", target);
        } else {
          const target = directStopTarget(state);
          if (!target) return;
          stoppedSnapshot = await conversation.control("stop", { runId, ...target });
        }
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
          snapshots.commit(stoppedSnapshot, { since, holdDraft: !!attached.current,
            view: generation === foregroundGeneration.current ? undefined : "background" });
        }
      }
    } catch (e) {
      if (start) start.stopping = undefined;
      if (generation === foregroundGeneration.current && (!turn || planningRecovery.current(turn))) {
        snapshots.push(runId);
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    } finally {
      settleStop?.();
    }
    if (turn && generation === foregroundGeneration.current && planningRecovery.current(turn) && isPlanning) {
      setIsPlanning(false);
      setPlannerStream(stopPlannerStream);
    }
    return stopped;
  }, [conversation, isPlanning, routeType, state, generation, observed, pending, recoveredPlanning, snapshots, setPlannerStream, planningRecovery,
    foregroundGeneration, setError]);

  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    planningRecovery, recoveredPlanning, failedPlanning, isPlanning, setIsPlanning, liveWorkRef, nextProvisionalId, beginRun,
    stream, plannerRunId, setPlannerStream, queuePlannerStream, hasAttachedRequest: () => attached.current !== null,
    active, publishing, publicationFailed, backendPlanning, plannerRunning, isAgentWorking, transcriptRunId, detach, handleInterrupt,
  };
}

export type PlannerSession = ReturnType<typeof usePlannerSession>;
