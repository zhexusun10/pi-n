import type { ConversationSummary, Snapshot } from "../types";
import { runCapabilities, runPermissions, type ActionPermission, type CapabilityView } from "./runCapabilities";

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

/** Superseded executions, retained prefixes and removed tasks are not
 * live attempts, even if an older Run omitted a supersession event. */
export function inactiveConversationExecutions(state: Pick<Snapshot, "supersededExecutionIds" | "executionHistory">) {
  const ids = new Set(state.supersededExecutionIds);
  for (const id of state.executionHistory?.retiredIds ?? []) ids.add(id);
  for (const window of state.executionHistory?.prefixes ?? []) ids.add(window.executionId);
  return ids;
}

export function usesDependencyScheduling(graph?: Snapshot["graph"]) {
  return graph?.nodes.some(node => node.isolatedWorkspace != null) ?? false;
}

// A DAG follow-up owns the scheduler even when no worker is live. Older
// batch Runs can remain in this phase after the source writer has stopped.
export function isGraphScheduling(phase: string, snapshot?: WorkSnapshot | null) {
  const capabilities = phase === snapshot?.phase ? runCapabilities(snapshot) : undefined;
  if (capabilities) return capabilities.scheduling;
  return snapshot?.planType === "graph" &&
    (phase === "running" || (phase === "followup" && usesDependencyScheduling(snapshot.graph)));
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

// Only the server knows whether a live worker shares a physical path
// with a publication input. A legacy view can retry only after writers drain.
export function publicationRetry(state: Snapshot): ActionPermission {
  const action = runPermissions(state)?.retryPublication;
  if (action) return action;
  if (state.phase !== "publication_failed") return { allowed: false, reason: "no_publication" };
  return runHasWriter(state) ? { allowed: false, reason: "running" } : { allowed: true };
}

// An approved dirty node is queued for dispatch. In an unapproved review
// draft it is only a proposed rerun and must not lock the graph editor.
export function graphWorkState(snapshot: Snapshot) {
  const publishing = snapshot.activityFacts?.publishing ?? (snapshot.phase === "publishing" || snapshot.phase === "merging");
  const publicationFailed = snapshot.phase === "publication_failed";
  const active = runCapabilities(snapshot)?.active ?? (publishing || publicationFailed || isGraphScheduling(snapshot.phase, snapshot) || runHasActiveExecutions(snapshot) ||
    (snapshot.approved && Object.values(snapshot.nodes).some(node => node.status === "dirty")));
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

/** A Run can leave its phase settled while work is still in flight: a standalone
 * publication Merger keeps `completed`, a Planner revision keeps its prior
 * phase while `planning.status === "running"`, and source-direct work keeps
 * `followup` (see the runtime contract in `docs/architecture/runtime.md`).
 * Conversely, a Serial Run commits `Finished`/`Failed` on its sole node slightly
 * before `Settled` flips `phase` out of `running`; checking settled nodes lets
 * the indicator retire on the same frame the conversation finishes. */
export function runHasLiveWork(phase: string, snapshot?: WorkSnapshot | null): boolean {
  const capabilities = phase === snapshot?.phase ? runCapabilities(snapshot) : undefined;
  if (capabilities) return capabilities.live;
  if (runHasWriter(snapshot) || isGraphScheduling(phase, snapshot)) return true;
  if (phase === "running" && snapshot?.planType === "serial") {
    const nodes = Object.values(snapshot.nodes ?? {});
    if (nodes.length > 0 && nodes.every(node =>
      node.status !== "running" && node.status !== "dirty" && node.status !== "waiting"
    )) {
      return false;
    }
  }
  return livePhaseNames.has(phase);
}
