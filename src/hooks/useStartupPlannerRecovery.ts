import { useEffect, useState } from "react";
import type { PlanningSummary, Snapshot } from "../types";
import type { PlannerQueries } from "../services/runQueries";
import type { RunSnapshotStore } from "../services/runSnapshotStore";
import { snapshotBelongsToWorkspace, workspaceKey } from "../services/workspaceConversations";
import { type createPlanningRecovery, hasCurrentPlanningRun, planningRecoveryDelay, recoveredPlanningForDisplay, runningPlanningFromSnapshot } from "../services/planningRecovery";
import { startVisibilityPolling } from "../services/visibilityPolling";
import { useStableCallback } from "./useStableCallback";

interface Options {
  plannerQueries: PlannerQueries;
  snapshots: RunSnapshotStore;
  recovery: ReturnType<typeof createPlanningRecovery>;
  state: Snapshot;
  repository: string;
  ready: boolean;
  busy: boolean;
  isPlanning: boolean;
  onSelect: (snapshot: Snapshot, switched: boolean) => void;
  onDiscover: (summary: PlanningSummary) => void;
  onAttach: (summary: PlanningSummary) => void;
}

/** Directory summaries discover orphan turns only during startup. They may
 * select a conversation only through its own validated durable Run snapshot. */
export function useStartupPlannerRecovery(options: Options) {
  const { snapshots, plannerQueries, recovery, state, repository, ready, busy, isPlanning } = options;
  const onSelect = useStableCallback(options.onSelect);
  const onDiscover = useStableCallback(options.onDiscover);
  const onAttach = useStableCallback(options.onAttach);
  const [recovered, setRecovered] = useState<PlanningSummary | null>(null);
  const [detached, setDetached] = useState(false);
  const running = state.planning?.status === "running";
  const discover = state.planType !== "serial" && ready && !detached && !busy && !isPlanning && !!repository &&
    (!hasCurrentPlanningRun(state, repository) || running || state.phase === "planning");
  const runId = state.runId;
  useEffect(() => {
    if (!discover) { setRecovered(null); return; }
    const scope = recovery.capture(repository);
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && recovery.current(scope) && snapshots.getView().planType !== "serial";
    const belongs = (summary: PlanningSummary) => !!summary.runId && !snapshots.isDeleted(summary.runId) &&
      workspaceKey(summary.repository || "") === workspaceKey(repository) && (!runId || summary.runId === runId);
    const select = (snapshot: Snapshot, since: number) => {
      const switched = snapshot.runId !== snapshots.getView().runId;
      if (!current() || snapshot.planType !== "graph" || !snapshotBelongsToWorkspace(snapshot, repository) || (runId && snapshot.runId !== runId) ||
        !snapshots.commit(snapshot, { since, view: "select" })) return false;
      const selected = snapshots.getView();
      if (!current() || !snapshots.connected(since) || selected.runId !== snapshot.runId) return false;
      onSelect(selected, switched);
      return true;
    };
    let planningId: string | undefined;
    let finished = false;
    let idleAttempts = 0;
    const poll = async () => {
      if (!current()) return;
      const since = snapshots.capture();
      const ownsRead = () => current() && snapshots.connected(since);
      try {
        let summary = planningId ? await plannerQueries.getPlanning(planningId, abort.signal)
          : (await plannerQueries.activePlannings(repository, abort.signal)).find(item => item.status === "running" && belongs(item));
        if (!ownsRead() || !summary || !belongs(summary)) return;
        if (summary.status === "running") {
          const view = snapshots.getView();
          const known = view.eventCursor !== undefined && view.runId === summary.runId && view.planningId === summary.planningId &&
            view.planning?.planningId === summary.planningId && view.planning.status === "running";
          const snapshot = known ? view : await plannerQueries.snapshotForRun(summary.runId!, abort.signal);
          if (!ownsRead() || !belongs(summary)) return;
          const restored = runningPlanningFromSnapshot(summary, snapshot, repository);
          if (!restored) {
            if (runId === snapshot.runId) select(snapshot, since);
            const staleId = summary.planningId;
            setRecovered(previous => previous?.planningId === staleId ? null : previous);
            planningId = undefined;
            return;
          }
          if (!known && !select(snapshot, since)) return;
          planningId = restored.planningId;
          setRecovered(restored);
          onDiscover(restored);
        } else {
          if (summary.status === "success") {
            const snapshot = await plannerQueries.getPlanningSnapshot(summary.planningId, repository, abort.signal);
            if (!ownsRead() || snapshot.runId !== summary.runId || !select(snapshot, since)) return;
          } else {
            void recovery.finish(recovery.begin(repository), summary, summary.planningId);
          }
          setRecovered(null);
          finished = true;
        }
      } catch (error) {
        if (ownsRead()) console.warn("Planning recovery:", error);
      }
    };
    const stop = startVisibilityPolling(async () => {
      await poll();
      if (!current() || finished) return null;
      const delay = planningRecoveryDelay(planningId, idleAttempts);
      if (!planningId) idleAttempts++;
      return delay;
    });
    return () => { stop(); abort.abort(); };
  }, [discover, repository, runId, state.planningId, state.phase, running, recovery, snapshots, plannerQueries, onSelect, onDiscover]);

  // A persisted turn can reattach immediately after a stream drop. Do not erase
  // a discovered turn just because its snapshot has no planning summary yet.
  useEffect(() => {
    if (state.planType === "serial") return;
    const next = recoveredPlanningForDisplay(state.planning, recovered, isPlanning, busy);
    if (next === undefined || (next?.planningId === recovered?.planningId && next?.status === recovered?.status)) return;
    setRecovered(next);
    if (next) onAttach(next);
  }, [state.planType, state.planning, recovered, isPlanning, busy, onAttach]);
  const detach = () => { setDetached(true); setRecovered(null); };
  return { recoveredPlanning: state.planType === "serial" ? null : recovered, detachPlanningRecovery: detach };
}
