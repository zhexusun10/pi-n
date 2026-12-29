import { latestMergerFor } from "../../lib/graphNodeIdentity";
import { useCallback } from "react";
import { captureDecision, currentObservation, sameVisit } from "../../lib/runCapabilities";
import { readConfirmedRun } from "./application/runPublication";
import { directStopTarget, openingStop } from "../../services/runControls";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { Snapshot } from "../../types";
import type { ConversationPort } from "../../services/conversationCommands";
import type { PlannerQueue } from "../../services/composerDrafts";
import type { RunSnapshotStore } from "../../services/runSnapshotStore";
import type { ConversationWorkbench } from "./useConversationWorkbench";

interface PlannerInterrupt {
  isPlanning: boolean;
  captureStop(): {
    current(): boolean;
    target(view: Snapshot): PlannerQueue | undefined;
    finish(): void;
  };
}

/** Resolve a click against the submitted opening or its observed writer.
 * Planner cancellation additionally owns the live stream for its attempt. */
export function useRunInterrupt(state: Snapshot, workbench: Pick<ConversationWorkbench, "starts" | "routeType">, snapshots: RunSnapshotStore,
  conversation: Pick<ConversationPort, "control" | "snapshotForRun">, foreground: Pick<RunForeground, "foregroundGeneration" | "setError">,
  planner?: PlannerInterrupt) {
  const { starts, routeType } = workbench;
  const { attached, pendingStarts } = starts;
  const { foregroundGeneration, setError } = foreground;
  const isPlanning = planner?.isPlanning;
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
    const turn = stoppingPlanner ? planner?.captureStop() : undefined;
    if (stoppingPlanner && !turn) return;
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
        // Each Stop names a dispatch, writer or Planner attempt. An unrelated
        // commit does not change that address or authorize a replacement.
        if (!sameVisit(observed, view, foregroundGeneration.current) || !currentObservation(view, snapshots.latest(runId))) return;
        // Only a confirmed Stop can start draft recovery. A background
        // refresh alone cannot return the stopped queue to this click.
        const connection = snapshots.connection;
        const readStopped = (error: unknown) => {
          if (snapshots.isDeleted(runId)) throw error;
          return readConfirmedRun(error, conversation, runId, connection);
        };
        if (targetNode) {
          if (!executionId) return;
          const writer = kind === "merger"
            ? latestMergerFor(view, executionId)
            : view.executions.filter(item => item.node === targetNode).at(-1);
          if (writer?.id !== executionId || writer.node !== targetNode || writer.status !== "running" || writer.completedAt != null) return;
          const fields = { runId, node: targetNode, executionId };
          stoppedSnapshot = await conversation.control(kind === "merger" ? "stop_merger" : "stop", fields).catch(readStopped);
        } else if (turn) {
          const target = turn.target(view);
          if (!target) return;
          stoppedSnapshot = await conversation.control("stop_planner", target);
        } else {
          const target = directStopTarget(state);
          if (!target) return;
          stoppedSnapshot = await conversation.control("stop", { runId, ...target }).catch(readStopped);
        }
      }
      // Keep the stream attached if the service rejects a stale Stop.
      if (turn && controller && attached.current === controller && turn.current()) {
        attached.current = null;
        controller.abort();
      }
      if (stoppedSnapshot?.runId === runId && !snapshots.isDeleted(runId)) {
        if (targetNode || direct) stopped = stoppedSnapshot;
        if (turn && !turn.current() && stoppedSnapshot.runId === snapshots.getView().runId) {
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
      if (generation === foregroundGeneration.current && (!turn || turn.current())) {
        snapshots.push(runId);
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    } finally {
      settleStop?.();
    }
    if (turn && generation === foregroundGeneration.current && turn.current()) turn.finish();
    return stopped;
  }, [conversation, isPlanning, routeType, state, generation, observed, pending, snapshots, planner,
    attached, pendingStarts, foregroundGeneration, setError]);
}

export type RunInterrupt = ReturnType<typeof useRunInterrupt>;
