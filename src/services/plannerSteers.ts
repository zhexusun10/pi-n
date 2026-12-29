import type { ChatMessage, GraphEvent } from "../types";
import { plannerBranch, plannerInputActive, type PlannerBranch } from "../lib/plannerHistory";
import { requestKey } from "../lib/steerRecords";
import type { DeliveryDisplay } from "./apiContract.generated";
import type { ExecutionEventIndex, PlannerSteerStatus } from "./executionIndex";

export type SteerDisplayStatus = DeliveryDisplay | "submitting" | undefined;
interface PlannerInput { id: string; planningId: string; message: ChatMessage; status: PlannerSteerStatus; display?: DeliveryDisplay; error?: string }
export type PlannerSteerRow = Omit<PlannerInput, "status" | "display"> & { status: SteerDisplayStatus };

/** A row in an old log cannot take over the active attempt's card. */
export function plannerRowKey(planningId: string | undefined, id: string) {
  return planningId ? requestKey(planningId, id) : id;
}

/** Failed sends can still have a pending card, never a delivered user row. */
export function plannerDeliveryVisible(branch: PlannerBranch, { submission, status }: { submission: GraphEvent; status: string }) {
  return status !== "failed" && status !== "withdrawn" && plannerInputActive(branch, submission);
}

/** Join projected inputs to local rows by request ID. The transcript owns
 * placement, never the right to show queue controls. */
export function plannerSteerRows(events: readonly GraphEvent[], messages: readonly ChatMessage[], options: {
  branch?: PlannerBranch;
  deliveries: ExecutionEventIndex["planner"];
  planning: boolean; activePlanningId?: string; settledPlanningId?: string; visibleIds: ReadonlySet<string>;
  /** Attempt-scoped row keys whose text this client returned after the send
   * was rejected. The draft owns that instruction; the durable submission must
   * not render a second copy of it. */
  revertedIds?: ReadonlySet<string>;
}): PlannerSteerRow[] {
  const branch = options.branch ?? plannerBranch(events);
  const rows = new Map<string, PlannerInput>();
  const local = new Map<string, PlannerInput>();
  for (const message of messages) {
    const id = message.plannerSteerId;
    const planningId = message.plannerAttemptId ?? message.plannerSource?.planningId;
    if (!id || !planningId || message.role !== "user" || message.steerRequestId || branch.removedPlanningIds.has(planningId)) continue;
    local.set(id, { id, planningId, message, status: message.plannerSteerStatus ?? "submitting", error: message.plannerSteerError });
  }
  for (const [id, { submission, status, receipt, display }] of options.deliveries) {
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
    rows.set(id, { id, planningId, message, status, display, error: receipt?.error });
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
    // Keep the message after Stop, but never transfer it to a new attempt.
    if (!active && row.status !== "failed" &&
        (options.planning || (options.settledPlanningId && row.planningId !== options.settledPlanningId))) return [];
    if (row.status === "consumed") {
      // The durable transcript owns a consumed turn. Keep a local handoff bubble
      // only while the turn is still live and its exact row has not rendered;
      // once the turn settles, a tail window that starts after the steer must
      // not leave a stale "taken by Planner" card at the bottom.
      if (!local.has(row.id) || !active) return [];
    }
    const status = row.status === "submitting" && active ? "submitting" as const : row.display;
    return [{ id: row.id, planningId: row.planningId, message: row.message, status,
      error: status === "failed" ? row.error : undefined }];
  });
}
