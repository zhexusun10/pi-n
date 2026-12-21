import type { ChatMessage, GraphEvent } from "../types";
import { plannerBranch, type PlannerBranch } from "../lib/plannerHistory";
import { plannerDeliveries, requestKey, type PlannerSteerStatus } from "../lib/steerDelivery";
import { plannerUserRows, type LegacyPlannerReceipts } from "./plannerText";

export interface PlannerSteerRow { id: string; planningId?: string; message: ChatMessage; status: PlannerSteerStatus; error?: string }

/** A row in an old log cannot take over the active attempt's card. */
export function plannerRowKey(planningId: string | undefined, id: string) {
  return planningId ? requestKey(planningId, id) : id;
}

/** Fold durable status evidence by request ID, never by instruction text. */
export function plannerSteerRows(events: readonly GraphEvent[], messages: readonly ChatMessage[], options: {
  branch?: PlannerBranch;
  planning: boolean; activePlanningId?: string; visibleIds: ReadonlySet<string>;
  /** Requests whose text this client returned to the composer after the send
   * was rejected. The draft owns that instruction; the durable submission must
   * not render a second copy of it. */
  revertedIds?: ReadonlySet<string>;
}): PlannerSteerRow[] {
  const { removedInputSequences, removedPlanningIds } = options.branch ?? plannerBranch(events);
  const rows = new Map<string, PlannerSteerRow>();
  const local = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (message.role === "user" && message.plannerSteerId && !message.steerRequestId) local.set(message.plannerSteerId, message);
  }
  for (const [id, { submission, status, receipt }] of plannerDeliveries(events)) {
    const source = local.get(id)?.plannerSource;
    if (source && source.planningId !== submission.planning_id) local.delete(id);
    if (removedInputSequences.has(submission.sequence) ||
        (submission.planning_id && removedPlanningIds.has(submission.planning_id))) {
      local.delete(id);
      continue;
    }
    const message = local.get(id) ?? { id: `msg-${id}`, role: "user" as const, text: submission.instruction || "",
      images: submission.images, timestamp: submission.timestamp, plannerSteerId: id };
    rows.set(id, { id, planningId: submission.planning_id, message, status, error: receipt?.error });
  }
  for (const [id, message] of local) {
    if (!rows.has(id)) {
      rows.set(id, { id, message, status: message.plannerSteerStatus ?? "submitting", error: message.plannerSteerError });
    }
  }
  return [...rows.values()].flatMap(row => {
    const key = plannerRowKey(row.planningId ?? options.activePlanningId, row.id);
    if (row.status === "withdrawn" || options.visibleIds.has(key)) return [];
    // A steer the send returned to the composer left no turn in the
    // conversation, so rebuilding its bubble from the durable submission would
    // show the same instruction in the pending area and in the input.
    if (row.status === "failed" && options.revertedIds?.has(row.id)) return [];
    const active = options.planning && (!row.planningId || row.planningId === options.activePlanningId);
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

export function planningOutputSteerIds(output: string, receipts?: LegacyPlannerReceipts): Set<string> {
  const ids = new Set<string>();
  // Only a rendered user row proves handoff. Queue updates and aggregate
  // messages can mention the same ID before or after that row.
  if (!receipts && !output.includes('"piNPlannerSteerId"')) return ids;
  for (const { steerId } of plannerUserRows(output.split("\n"), receipts)) {
    if (steerId) ids.add(steerId);
  }
  return ids;
}
