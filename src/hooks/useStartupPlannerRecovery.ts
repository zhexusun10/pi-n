import { useEffect, useState } from "react";
import type { PlanningSummary, Snapshot } from "../types";
import type { PlannerQueue } from "../services/composerDrafts";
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
  const [attached, setAttached] = useState<PlannerQueue | null>(null);
  const [detached, setDetached] = useState(false);
  const running = state.activityFacts?.plannerRunning === true;
  const discover = state.planType !== "serial" && ready && !detached && !busy && !isPlanning && !!repository &&
    (!hasCurrentPlanningRun(state, repository) || running || state.phase === "planning");
  const runId = state.runId;
  useEffect(() => {
    if (!discover) return;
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
        const summary = planningId ? await plannerQueries.getPlanning(planningId, abort.signal)
          : (await plannerQueries.activePlannings(repository, abort.signal)).find(item => item.status === "running" && belongs(item));
        if (!ownsRead() || !summary || !belongs(summary)) return;
        if (summary.status === "running") {
          let restored = runningPlanningFromSnapshot(summary, snapshots.getView(), repository);
          if (!restored) {
            const snapshot = await plannerQueries.snapshotForRun(summary.runId!, abort.signal);
            if (!ownsRead() || !belongs(summary)) return;
            restored = runningPlanningFromSnapshot(summary, snapshot, repository);
            if (!restored) {
              if (runId === snapshot.runId) select(snapshot, since);
              planningId = undefined;
              return;
            }
            if (!select(snapshot, since)) return;
          }
          planningId = restored.planningId;
          onDiscover(restored);
        } else {
          // A failed summary can reach disk before the Run commits its
          // terminal event. Recheck the same attempt on the next poll.
          const snapshot = await plannerQueries.getPlanningSnapshot(summary.planningId, repository, abort.signal);
          if (!ownsRead() || snapshot.runId !== summary.runId || snapshot.activityFacts?.plannerRunning) return;
          finished = select(snapshot, since);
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

  // A discovery can select a validated snapshot, not override it. Keep only
  // the attachment identity so metrics updates don't repeat UI side effects.
  const recoveredPlanning = recoveredPlanningForDisplay(state, attached, isPlanning, busy);
  useEffect(() => {
    if (!recoveredPlanning) {
      if (attached) setAttached(null);
      return;
    }
    const { planningId } = recoveredPlanning;
    if (attached?.runId === runId && attached.planningId === planningId) return;
    setAttached({ runId, planningId });
    onAttach(recoveredPlanning);
  }, [runId, recoveredPlanning, attached, onAttach]);
  const detach = () => { setDetached(true); setAttached(null); };
  return { recoveredPlanning, detachPlanningRecovery: detach };
}
