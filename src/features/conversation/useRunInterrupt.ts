import { useCallback } from "react";
import { canDispatchFrom, captureDecision, currentObservation } from "../../lib/runCapabilities";
import { directStopTarget, openingStop } from "../../services/runControls";
import { stopPlannerStream } from "../../services/plannerStream";
import { resolvePlannerQueue } from "../../services/planningRecovery";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { Snapshot } from "../../types";
import type { ConversationPort } from "../../services/conversationCommands";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { RunSnapshotStore } from "../../services/runSnapshotStore";
import type { RunStarts } from "./application/runStarts";

/** Resolve a click against the submitted opening or its observed writer.
 * Planner cancellation additionally owns the live stream for its attempt. */
export function useRunInterrupt(state: Snapshot, starts: RunStarts, snapshots: RunSnapshotStore,
  conversation: Pick<ConversationPort, "control">, foreground: Pick<RunForeground, "foregroundGeneration" | "setError">,
  planner: Pick<PlannerSession, "planningRecovery" | "isPlanning" | "setIsPlanning" | "setPlannerStream" | "routeType" | "recoveredPlanning">) {
  const { attached, pendingStarts } = starts;
  const { foregroundGeneration, setError } = foreground;
  const { planningRecovery, isPlanning, setIsPlanning, setPlannerStream, routeType, recoveredPlanning } = planner;
  const generation = foregroundGeneration.current;
  const observed = captureDecision(state, generation);
  const pending = isPlanning || state.runId.startsWith("pending-") ? pendingStarts.get(state.runId) : undefined;
  return useCallback(async (targetNode?: string, executionId?: string, kind?: "node" | "merger") => {
    if (generation !== foregroundGeneration.current) return;
    const controller = attached.current;
    let runId = state.runId;
    if (!runId || snapshots.getView().runId !== runId || snapshots.isDeleted(runId)) return;
    // A reopened Run takes its identity from its running summary. An old
    // detached request may still be waiting for its final response.
    const start = !targetNode ? pending : undefined;
    if (start && pendingStarts.get(runId) !== start) return;
    const direct = (start?.mode ?? routeType) === "serial";
    const stoppingPlanner = !targetNode && !direct;
    const turn = stoppingPlanner ? planningRecovery.capture() : null;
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
    attached, pendingStarts, foregroundGeneration, setError, setIsPlanning]);
}

export type RunInterrupt = ReturnType<typeof useRunInterrupt>;
