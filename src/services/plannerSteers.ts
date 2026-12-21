import type { ChatMessage, GraphEvent } from "../types";
import { plannerDeliveries, type PlannerSteerStatus } from "../lib/steerDelivery";
import { plannerUserRows, type LegacyPlannerReceipts } from "./plannerText";

export interface PlannerSteerRow { id: string; planningId?: string; message: ChatMessage; status: PlannerSteerStatus; error?: string }

const PLANNER_TURN_EVENTS = new Set([
  "created", "graph_revised", "planner_workspace_selected",
  "planner_review_started", "planner_turn_aborted", "planning_failed",
]);

function abandonedPlannerSteerIds(events: readonly GraphEvent[]): Set<string> {
  const abandoned = new Set<string>();
  for (let editIndex = 0; editIndex < events.length; editIndex += 1) {
    const edit = events[editIndex];
    if (edit.type !== "planner_conversation_edited") continue;
    if (edit.first_turn) {
      for (let i = 0; i < editIndex; i += 1) {
        if (events[i].type === "planner_steer_submitted" && events[i].request_id) {
          abandoned.add(events[i].request_id!);
        }
      }
      continue;
    }
    const target = edit.old_instruction?.trim();
    if (target === undefined) continue;
    let startIndex = -1;
    let matchedPlanningId: string | undefined;
    for (let i = editIndex - 1; i >= 0; i -= 1) {
      const item = events[i];
      if (item.type === "planner_steer_submitted" && item.instruction?.trim() === target) {
        startIndex = i;
        break;
      }
      if (item.type && PLANNER_TURN_EVENTS.has(item.type) && item.planning?.goal?.trim() === target) {
        startIndex = i;
        matchedPlanningId = item.planning_id || item.planning?.planningId;
        break;
      }
    }
    if (startIndex < 0) continue;
    for (let i = 0; i < editIndex; i += 1) {
      const item = events[i];
      if (item.type !== "planner_steer_submitted" || !item.request_id) continue;
      if (i >= startIndex || (matchedPlanningId && item.planning_id === matchedPlanningId)) {
        abandoned.add(item.request_id);
      }
    }
  }
  return abandoned;
}

/** Fold durable status evidence by request ID, never by instruction text. */
export function plannerSteerRows(events: readonly GraphEvent[], messages: readonly ChatMessage[], options: {
  planning: boolean; activePlanningId?: string; visibleIds: ReadonlySet<string>;
  /** Requests whose text this client returned to the composer after the send
   * was rejected. The draft owns that instruction; the durable submission must
   * not render a second copy of it. */
  revertedIds?: ReadonlySet<string>;
}): PlannerSteerRow[] {
  const abandoned = abandonedPlannerSteerIds(events);
  const rows = new Map<string, PlannerSteerRow>();
  const local = new Map(messages.filter(message => message.plannerSteerId).map(message => [message.plannerSteerId!, message]));
  for (const [id, { submission, status, receipt }] of plannerDeliveries(events)) {
    if (abandoned.has(id)) continue;
    const message = local.get(id) ?? { id: `msg-${id}`, role: "user" as const, text: submission.instruction || "",
      images: submission.images, timestamp: submission.timestamp, plannerSteerId: id };
    rows.set(id, { id, planningId: submission.planning_id, message, status, error: receipt?.error });
  }
  for (const [id, message] of local) {
    if (!abandoned.has(id) && !rows.has(id)) {
      rows.set(id, { id, message, status: message.plannerSteerStatus ?? "submitting", error: message.plannerSteerError });
    }
  }
  return [...rows.values()].flatMap(row => {
    if (row.status === "withdrawn" || options.visibleIds.has(row.id)) return [];
    // A steer the send returned to the composer left no turn in the
    // conversation, so rebuilding its bubble from the durable submission would
    // show the same instruction in the pending area and in the input.
    if (options.revertedIds?.has(row.id)) return [];
    const active = options.planning && (!row.planningId || !options.activePlanningId || row.planningId === options.activePlanningId);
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
