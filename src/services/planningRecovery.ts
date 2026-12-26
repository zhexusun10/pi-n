import type { PlanningSummary, Snapshot } from "../types";
import { plannerLogEnd, type PlannerBranch } from "../lib/plannerHistory";
import type { PlannerQueries } from "./runQueries";
import type { PlannerQueue } from "./composerDrafts";
import type { PlannerStreamState } from "./plannerStream";
import { workspaceKey } from "./workspaceConversations";
import { deduceRouteType } from "./executionRoute";
import { runPermissions } from "../lib/runCapabilities";

/** The same projection supplies the visible action and the attempt it
 * targets. A stale local failure cannot authorize or hide a newer retry. */
export function plannerContinuation(snapshot: Snapshot, failed?: PlanningSummary | null): PlanningSummary | undefined {
  const { runId } = snapshot;
  const eligible = runPermissions(snapshot)?.continuePlanner.allowed ?? snapshot.canContinuePlanner;
  if (eligible !== undefined) {
    const turn = snapshot.planning;
    return eligible && turn && turn.runId === runId && !!turn.planningId ? turn : undefined;
  }
  // Old offline snapshots predate server eligibility. Never resume an
  // attempt that may depend on unpublished files in a private workspace.
  const previous = failed ?? snapshot.planning;
  return runId && previous?.runId === runId && previous.planningId && previous.status === "failed" &&
    previous.planType === "graph" && !previous.workspaceExecutionId &&
    (!previous.worktree || !previous.repository || workspaceKey(previous.worktree) === workspaceKey(previous.repository))
    ? previous : undefined;
}

export function isPlannerStop(error: string): boolean {
  return error === "Planning was stopped for this Run";
}

export function planningErrorForDisplay(error: string): string {
  if (isPlannerStop(error)) return "";
  if (!error.trimStart().startsWith("[")) return error;
  try {
    const diagnostics = JSON.parse(error);
    if (!Array.isArray(diagnostics)) return error;
    const visible = diagnostics.filter(item => item?.code !== "E001");
    if (visible.length === diagnostics.length) return error;
    return visible.length ? JSON.stringify(visible) : "";
  } catch {
    return error;
  }
}

export function hasCurrentPlanningRun(snapshot: Snapshot, repository: string) {
  if (!snapshot.runId || !snapshot.config?.repository || !repository) return false;
  return (
    workspaceKey(snapshot.config.repository) === workspaceKey(repository) &&
    [
      "planning",
      "planning_failed",
      "awaiting_approval",
      "running",
      "paused",
      "needs_attention",
      "completed",
      "publishing",
      "merging",
    ].includes(snapshot.phase)
  );
}

/** Directory summaries are discovery hints, not Run snapshots. A linked turn
 * must still be current and running in its own repository's durable snapshot. */
export function runningPlanningFromSnapshot(
  summary: PlanningSummary,
  snapshot: Snapshot,
  repository: string,
): PlanningSummary | null {
  if (summary.status !== "running" || !summary.runId || snapshot.runId !== summary.runId ||
    !snapshot.config?.repository || workspaceKey(snapshot.config.repository) !== workspaceKey(repository) ||
    workspaceKey(summary.repository || "") !== workspaceKey(repository)) return null;
  const planning = snapshot.planning;
  const id = planning?.planningId || snapshot.planningId;
  if (id !== summary.planningId || (snapshot.planningId && snapshot.planningId !== summary.planningId)) return null;
  if (planning?.status ? planning.status !== "running" : snapshot.phase !== "planning") return null;
  const route = deduceRouteType(snapshot);
  return { ...summary, ...planning, runId: snapshot.runId,
    planType: route === "undecided" ? planning?.planType ?? summary.planType : route };
}

/** Resolve the viewed queue, never the most recent historical log. A local
 * revision must wait for its own admission: the snapshot may still describe
 * the previous, settled turn. After navigation the running snapshot owns it. */
export function resolvePlannerQueue(state: Snapshot, { stream, recovered, branch }: {
  stream?: Pick<PlannerStreamState, "runId" | "planningId" | "recoveringPlanningId">;
  recovered?: PlanningSummary | null;
  branch?: PlannerBranch;
}): PlannerQueue | undefined {
  const { runId, planning } = state;
  if (!runId?.trim() || runId.startsWith("pending-") || state.planType === "serial" || planning?.planType === "serial") return;
  const running = planning?.status === "running" ? planning : undefined;
  const planningId = stream ? stream.planningId : running?.planningId ?? recovered?.planningId;
  if (typeof planningId !== "string" || !planningId.trim() || plannerLogEnd(branch, planningId) !== undefined) return;
  if (stream && (stream.runId !== runId || (stream.recoveringPlanningId && stream.recoveringPlanningId !== planningId))) return;
  if (planning?.runId && planning.runId !== runId) return;
  if (recovered && (recovered.status !== "running" || recovered.planningId !== planningId ||
      (recovered.runId && recovered.runId !== runId) || recovered.planType === "serial")) return;

  // Only a snapshot claiming live work can corroborate (or contradict) an
  // admission. A terminal summary for this exact attempt rules it out.
  if (running || recovered || state.phase === "planning" || state.activityFacts?.plannerRunning) {
    if (state.activityFacts?.plannerRunning === false || (state.planningId && state.planningId !== planningId)) return;
    if (planning && (!running || planning.planningId !== planningId)) return;
  } else if (planning?.planningId === planningId && planning.status) return;
  return { runId, planningId };
}

export function planningRecoveryDelay(planningId: string | undefined, idleAttempts: number) {
  return planningId ? 1500 : idleAttempts === 0 ? 15000 : 30000;
}

/** The snapshot's persisted running Planner is only a display recovery while no
 * live turn owns the browser stream. A new turn (or a final status) must retire
 * it; otherwise its ID keeps the whole conversation marked as running.
 *
 * `undefined` means "keep the current recovery": a durable `list_plannings`
 * poll can discover a running turn whose run snapshot has no planning summary
 * yet, and erasing that discovery would stop its transcript from mounting. */
export function recoveredPlanningForDisplay(
  planning: PlanningSummary | null | undefined,
  recovered: PlanningSummary | null,
  live: boolean,
  busy: boolean,
): PlanningSummary | null | undefined {
  if (!planning) return live ? null : undefined;
  const same = recovered?.planningId === planning.planningId;
  // A run switch can briefly pair a poll-discovered newer turn with the
  // previous run's terminal summary. Do not let the older snapshot erase it.
  if (recovered && !same && (planning.createdAt ?? 0) <= (recovered.createdAt ?? 0)) return undefined;
  if (planning.status !== "running") return null;
  // A live stream owns the turn; retire the display-only recovery instead of
  // letting its ID keep the conversation marked as running.
  if (live) return null;
  // A request is already in flight: keep an existing recovery instead of
  // clearing (unmount flash) or adopting a new one mid-request.
  if (busy) return same ? planning : undefined;
  return planning;
}

type Scope = { repository?: string; generation: number };
type PlanningRecoverySource = Pick<PlannerQueries, "listPlannings" | "getPlanning">;

// One owner for restoration and live terminal results. Invalidate synchronously,
// before a picker, repository lookup, or new planning request can yield.
export function createPlanningRecovery(service: PlanningRecoverySource, publish: (summary: PlanningSummary | null) => void) {
  let generation = 0;
  let request = 0;
  const current = (scope: Scope) => scope.generation === generation;
  const begin = (repository?: string): Scope => {
    generation++;
    request++;
    publish(null);
    return { repository, generation };
  };
  return {
    begin,
    capture: (repository?: string): Scope => ({ repository, generation }),
    current,
    async restore(scope: Scope, snapshot?: Snapshot) {
      if (!current(scope) || !scope.repository) return;
      const ticket = ++request;
      try {
        const summaries = await service.listPlannings(scope.repository);
        if (!current(scope) || ticket !== request) return;
        const latest = summaries[0];
        const runTime = snapshot?.planning?.createdAt || 0;
        publish(latest?.runId && latest.repository && workspaceKey(latest.repository) === workspaceKey(scope.repository) &&
          (latest.status === "failed" || !!latest.error) &&
          (!snapshot?.runId || !snapshot.planning || (latest.createdAt || 0) >= runTime)
          ? latest : null);
      } catch {
        if (current(scope) && ticket === request) publish(null);
      }
    },
    async finish(scope: Scope, summary?: PlanningSummary, planningId?: string) {
      if (!current(scope)) return;
      const ticket = ++request;
      publish(null);
      const id = planningId || summary?.planningId;
      try {
        const result = summary || (id ? await service.getPlanning(id) : null);
        if (!current(scope) || ticket !== request) return;
        if (result?.runId && result.repository && scope.repository &&
          workspaceKey(result.repository) === workspaceKey(scope.repository) && result.planningId === id &&
          (result.status === "failed" || !!result.error)) publish(result);
      } catch {
        // The request error remains visible; missing history must not restore stale data.
      }
    },
  };
}
