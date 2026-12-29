import type { ConversationSummary, Snapshot } from "../types";
import { runCapabilities, type CapabilityView } from "./runCapabilities";

type WorkSnapshot = CapabilityView & Partial<Pick<Snapshot, "phase" | "planType" | "graph" | "executions" | "mergers" | "nodes" | "resultExecution" | "planning" | "activityFacts">>;

export function inactiveConversationExecutions(state: Pick<Snapshot, "supersededExecutionIds" | "executionHistory">) {
  const ids = new Set(state.supersededExecutionIds);
  for (const id of state.executionHistory?.retiredIds ?? []) ids.add(id);
  for (const window of state.executionHistory?.prefixes ?? []) ids.add(window.executionId);
  return ids;
}

export function isGraphScheduling(phase: string, snapshot?: WorkSnapshot | null) {
  return phase === snapshot?.phase && runCapabilities(snapshot)?.scheduling === true;
}

export function summaryHasWriter(summary: Pick<ConversationSummary, "hasActiveExecutions" | "plannerRunning">) {
  return Boolean(summary.hasActiveExecutions || summary.plannerRunning);
}

export function plannerRunning(snapshot?: WorkSnapshot | null) {
  return snapshot?.activityFacts?.plannerRunning === true;
}

export function runHasWriter(snapshot?: WorkSnapshot | null) {
  return plannerRunning(snapshot) || runHasActiveExecutions(snapshot);
}

// Active protects the committed topology (including between dispatches).
// It is not the same as the live flag used for polling.
export function graphWorkState(snapshot: Snapshot) {
  const active = runCapabilities(snapshot)?.active === true;
  const backendPlanning = snapshot.phase === "planning" || plannerRunning(snapshot);
  return { active, backendPlanning };
}

/** `dirty` is an invalidated result waiting for dispatch, not a live writer. */
export function runHasActiveExecutions(snapshot?: WorkSnapshot | null): boolean {
  const facts = snapshot?.activityFacts;
  return !!facts && (facts.executionRunning || facts.nodeRunning || facts.mergerRunning || facts.resultRunning);
}

export function runHasLiveWork(phase: string, snapshot?: WorkSnapshot | null): boolean {
  return phase === snapshot?.phase && runCapabilities(snapshot)?.live === true;
}
