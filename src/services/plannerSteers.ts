import type { ChatMessage, GraphEvent, PlanningSummary, Snapshot } from "../types";
import type { PlannerQueue } from "./composerDrafts";
import type { PlannerStreamState } from "./plannerStream";
import { plannerBranch, plannerInputActive, plannerLogEnd, type PlannerBranch } from "../lib/plannerHistory";
import { requestKey } from "../lib/steerRecords";
import { indexExecutionEvents, type ExecutionEventIndex, type PlannerSteerStatus } from "./executionIndex";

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

export interface PlannerSteerRow { id: string; planningId: string; message: ChatMessage; status: PlannerSteerStatus; error?: string }

/** A row in an old log cannot take over the active attempt's card. */
export function plannerRowKey(planningId: string | undefined, id: string) {
  return planningId ? requestKey(planningId, id) : id;
}

/** Failed sends can still have a pending card, never a delivered user row. */
export function plannerDeliveryVisible(branch: PlannerBranch, { submission, status }: { submission: GraphEvent; status: string }) {
  return status !== "failed" && status !== "withdrawn" && plannerInputActive(branch, submission);
}

/** Fold durable status evidence by request ID, never by instruction text. */
export function plannerSteerRows(events: readonly GraphEvent[], messages: readonly ChatMessage[], options: {
  branch?: PlannerBranch;
  deliveries?: ExecutionEventIndex["planner"];
  planning: boolean; activePlanningId?: string; settledPlanningId?: string; visibleIds: ReadonlySet<string>;
  /** Attempt-scoped row keys whose text this client returned after the send
   * was rejected. The draft owns that instruction; the durable submission must
   * not render a second copy of it. */
  revertedIds?: ReadonlySet<string>;
}): PlannerSteerRow[] {
  const branch = options.branch ?? plannerBranch(events);
  const rows = new Map<string, PlannerSteerRow>();
  const local = new Map<string, PlannerSteerRow>();
  for (const message of messages) {
    const id = message.plannerSteerId;
    const planningId = message.plannerAttemptId ?? message.plannerSource?.planningId;
    if (!id || !planningId || message.role !== "user" || message.steerRequestId || branch.removedPlanningIds.has(planningId)) continue;
    local.set(id, { id, planningId, message, status: message.plannerSteerStatus ?? "submitting", error: message.plannerSteerError });
  }
  for (const [id, { submission, status, receipt }] of options.deliveries ?? indexExecutionEvents(events).planner) {
    const planningId = submission.planning_id;
    const bridge = local.get(id);
    // IDs are reserved across attempts. A foreign receipt must neither
    // acknowledge this bridge nor create a second card with the same ID.
    if (!planningId || (bridge && bridge.planningId !== planningId)) continue;
    if (!plannerInputActive(branch, submission)) {
      local.delete(id);
      continue;
    }
    const message = bridge?.message ?? { id: `msg-${id}`, role: "user" as const, text: submission.instruction || "",
      images: submission.images, timestamp: submission.timestamp, plannerSteerId: id, plannerAttemptId: planningId };
    rows.set(id, { id, planningId, message, status, error: receipt?.error });
  }
  for (const [id, row] of local) if (!rows.has(id)) rows.set(id, row);
  return [...rows.values()].flatMap(row => {
    const key = plannerRowKey(row.planningId, row.id);
    if (row.status === "withdrawn" || options.visibleIds.has(key)) return [];
    // A steer the send returned to the composer left no turn in the
    // conversation, so rebuilding its bubble from the durable submission would
    // show the same instruction in the pending area and in the input.
    if (row.status === "failed" && options.revertedIds?.has(key)) return [];
    const active = options.planning && row.planningId === options.activePlanningId;
    // A stopped turn can still show its uncertain delivery. Once a different
    // turn takes over, its pending area must not inherit that card.
    if (!active && row.status !== "failed" &&
        (options.planning || (options.settledPlanningId && row.planningId !== options.settledPlanningId))) return [];
    if (row.status === "consumed") {
      // The durable transcript owns a consumed turn. Keep a local handoff bubble
      // only while the turn is still live and its exact row has not rendered;
      // once the turn settles, a tail window that starts after the steer must
      // not leave a stale "taken by Planner" card at the bottom.
      if (!local.has(row.id) || !active) return [];
    } else if (!active && ["submitting", "submitted", "queued", "accepted"].includes(row.status)) {
      row = { ...row, status: "unknown" };
    }
    return [row];
  });
}
