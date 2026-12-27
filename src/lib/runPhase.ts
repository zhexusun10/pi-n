import type { ConversationSummary, Snapshot } from "../types";
import { runCapabilities, type CapabilityView } from "./runCapabilities";

/**
 * Run phases whose own progress is enough to call the Run live: a Planner turn,
 * executing nodes, publication, and the native launch step.
 *
 * `awaiting_approval`, `followup`, `paused` and `needs_attention` are
 * deliberately absent. Waiting for user approval is idle until approved, and a
 * source-direct edit leaves the Run in `followup` once it settles, so those
 * phases alone say nothing about work in flight; live writers cover them.
 */
const livePhaseNames = new Set([
  "planning",
  "running",
  "publishing",
  "merging",
  "launching_result",
]);

type WorkSnapshot = CapabilityView & Partial<Pick<Snapshot, "phase" | "planType" | "graph" | "executions" | "mergers" | "nodes" | "resultExecution" | "planning" | "activityFacts">>;

export function inactiveConversationExecutions(state: Pick<Snapshot, "supersededExecutionIds" | "executionHistory">) {
  const ids = new Set(state.supersededExecutionIds);
  for (const id of state.executionHistory?.retiredIds ?? []) ids.add(id);
  for (const window of state.executionHistory?.prefixes ?? []) ids.add(window.executionId);
  return ids;
}

export function usesDependencyScheduling(graph?: Snapshot["graph"]) {
  return graph?.nodes.some(node => node.isolatedWorkspace != null) ?? false;
}

export function isGraphScheduling(phase: string, snapshot?: WorkSnapshot | null) {
  return phase === snapshot?.phase && runCapabilities(snapshot)?.scheduling === true;
}

export function summaryHasWriter(summary: Pick<ConversationSummary, "hasActiveExecutions" | "plannerRunning">) {
  return Boolean(summary.hasActiveExecutions || summary.plannerRunning);
}

export function plannerRunning(snapshot?: WorkSnapshot | null) {
  return snapshot?.activityFacts?.plannerRunning ?? (snapshot?.planning?.status === "running");
}

export function runHasWriter(snapshot?: WorkSnapshot | null) {
  return plannerRunning(snapshot) || runHasActiveExecutions(snapshot);
}

// Local animation and sidebar hints are not scheduler decisions.
export function graphWorkState(snapshot: Snapshot) {
  const publishing = snapshot.activityFacts?.publishing === true;
  const publicationFailed = snapshot.phase === "publication_failed";
  const active = runCapabilities(snapshot)?.active === true;
  const backendPlanning = snapshot.phase === "planning" || plannerRunning(snapshot);
  return { active, publishing, publicationFailed, backendPlanning };
}

/** `dirty` is an invalidated result waiting for dispatch, not a live writer. */
export function runHasActiveExecutions(snapshot?: WorkSnapshot | null): boolean {
  if (!snapshot) return false;
  const facts = snapshot.activityFacts;
  if (facts) return facts.executionRunning || facts.nodeRunning || facts.mergerRunning || facts.resultRunning;
  return (snapshot.executions ?? []).some(item => item.status === "running")
    || (snapshot.mergers ?? []).some(item => item.status === "running")
    || Object.values(snapshot.nodes ?? {}).some(item => item.status === "running")
    || snapshot.resultExecution?.status === "running";
}

/** Sidebar summaries have no decision. Keep their coarse phase indicator
 * separate from a named Run's live flag; never infer it from retry roots. */
export function runHasLiveWork(phase: string, snapshot?: WorkSnapshot | null): boolean {
  const capabilities = phase === snapshot?.phase ? runCapabilities(snapshot) : undefined;
  if (capabilities) return capabilities.live;
  return runHasWriter(snapshot) || livePhaseNames.has(phase);
}
