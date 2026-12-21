import type { ChatMessage, GraphEvent, Snapshot } from "../types";
import { createUuid } from "./uuid";

/** A new turn cannot also be a receipt, log cursor or occurrence of the old one. */
const deliveryFields = ["plannerSteerId", "plannerSteerStatus", "plannerSteerError", "steerRequestId", "steerOrdinal",
  "inlineSteerOrdinal", "executionId", "userTurnOffset", "piMessageTimestamp", "plannerSource", "delivery", "pendingExecution"] as const;

export function withoutSteerIdentity(message: ChatMessage): ChatMessage {
  if (!deliveryFields.some(key => key in message)) return message;
  const copy = { ...message };
  for (const key of deliveryFields) delete copy[key];
  return copy;
}

export function newExecutionSteer(message: ChatMessage, executionId: string, requestId = createUuid()): ChatMessage {
  return { ...withoutSteerIdentity(message), id: `msg-${requestId}`, delivery: "steered", executionId, steerRequestId: requestId };
}

export function requestKey(owner: string, request: string) {
  return `${owner}\u0000id:${request}`;
}

export type PlannerSteerStatus = NonNullable<ChatMessage["plannerSteerStatus"]>;
type RecordedStatus = Exclude<PlannerSteerStatus, "submitting">;
type Delivery = { submission: GraphEvent; status: RecordedStatus; receipt?: GraphEvent };

function isReceipt(status: string | undefined): status is Exclude<RecordedStatus, "submitted"> {
  return status === "queued" || status === "accepted" || status === "consumed" || status === "handled"
    || status === "failed" || status === "unknown" || status === "withdrawn";
}

/** The server decides transitions. Only a submission creates a slot; its
 * latest committed receipt must have the same role, owner and request. Planner
 * IDs are reserved across attempts, so keep that public map keyed by ID. */
function deliveryLog(events: readonly GraphEvent[], role: "planner" | "execution", onlyId?: string) {
  const planner = role === "planner";
  const deliveries = new Map<string, Delivery>();
  const owners = new Map<number, string>();
  const removed = new Set<number>();
  for (const event of events) {
    const { request_id: id, execution_id: execution, type } = event;
    if (!planner && type === "steered" && execution) owners.set(event.sequence, execution);
    if (!planner && type === "steers_withdrawn" && execution) {
      for (const sequence of event.message_sequences ?? []) {
        if (sequence < event.sequence && owners.get(sequence) === execution) removed.add(sequence);
      }
    }
    if (!id || (onlyId !== undefined && id !== onlyId)) continue;
    const submission = type === (planner ? "planner_steer_submitted" : "steered");
    if (!submission && type !== (planner ? "planner_steer_status" : "node_steer_status")) continue;
    const key = planner ? id : execution && requestKey(execution, id);
    if (!key || (planner && !event.planning_id)) continue;
    if (submission) {
      if (!deliveries.has(key)) deliveries.set(key, { submission: event, status: "submitted" });
    } else if (isReceipt(event.status)) {
      const row = deliveries.get(key);
      if (!row || (planner && row.submission.planning_id !== event.planning_id)) continue;
      row.status = event.status;
      row.receipt = event;
    }
  }
  return { deliveries, removed };
}

export function plannerDeliveries(events: readonly GraphEvent[], onlyId?: string) {
  return deliveryLog(events, "planner", onlyId).deliveries;
}

export function plannerSteerReceipt(events: readonly GraphEvent[], id?: string) {
  const row = id ? plannerDeliveries(events, id).get(id) : undefined;
  return { recorded: !!row, status: row?.status, error: row?.receipt?.error };
}

/** Absence can race admission. Only a scoped rejection gives the draft
 * back; a confirmed withdrawal has its own separate, replayable receipt. */
export function plannerSteerOwner(send: { recorded: boolean; status?: string }): "composer" | "pending" {
  return send.recorded && send.status === "failed" ? "composer" : "pending";
}

export function withdrawnSteerSequences(events: readonly GraphEvent[]) {
  return events.some(event => event.type === "steers_withdrawn") ? deliveryLog(events, "execution").removed : new Set<number>();
}

/** Select the current attempt in each role independently. A literal node
 * called "merger" can have the same wire name as a publication Merger. */
export function executionQueueKind(snapshot: Snapshot, node: string, id: string) {
  if (snapshot.supersededExecutionIds?.includes(id)) return;
  const owns = (items: Snapshot["executions"] = []) => items.filter(item => item.node === node).at(-1)?.id === id;
  const worker = owns(snapshot.executions);
  if (worker === owns(snapshot.mergers)) return;
  return worker ? "node" : "merger";
}

/** Limit post-Stop readback to executions with possible queue input. This
 * identifies owners to ask, never individual messages to restore. */
export function executionsWithQueueInput(events: readonly GraphEvent[]) {
  const { deliveries, removed } = deliveryLog(events, "execution");
  const owners = new Set<string>();
  for (const { submission, status } of deliveries.values()) {
    if (submission.execution_id && !removed.has(submission.sequence) &&
        (status === "submitted" || status === "queued" || status === "unknown")) owners.add(submission.execution_id);
  }
  return owners;
}

export function nodeSteerReceipts(events: readonly GraphEvent[]) {
  const { deliveries } = deliveryLog(events, "execution");
  return (message: ChatMessage) => isExecutionSteer(message) && message.steerRequestId
    ? deliveries.get(requestKey(message.executionId, message.steerRequestId))?.receipt : undefined;
}

/** Index submissions, not status updates. An intervention sent before dispatch
 * has no execution yet: its unique Run request may become a live Steer. Once
 * bound, neither a different owner nor a stale event-shaped UI ID can win. */
export function recordedMessageLookup(events: readonly GraphEvent[], executionOf = (event: GraphEvent) => event.execution_id) {
  const bound = new Map<string, GraphEvent>();
  const requests = new Map<string, GraphEvent | undefined>();
  const sequences = new Map<string, GraphEvent>();
  for (const event of events) {
    if (event.type !== "steered" && event.type !== "node_messaged" &&
        event.type !== "invalidated" && event.type !== "conversation_edited") continue;
    sequences.set(`event-${event.sequence}`, event);
    const id = event.request_id;
    if (!id || event.type === "conversation_edited" || event.human === false) continue;
    requests.set(id, requests.has(id) ? undefined : event);
    const execution = executionOf(event);
    if (execution) bound.set(requestKey(execution, id), event);
  }
  return (message: ChatMessage) => {
    if (message.role !== "user" || message.plannerSteerId || message.plannerSource) return;
    const { executionId, steerRequestId: id, delivery, node } = message;
    const event = !id ? sequences.get(message.id)
      : executionId ? bound.get(requestKey(executionId, id)) : requests.get(id);
    if (!event) return;
    const target = event.target ?? event.node;
    if (node && target && node !== target) return;
    if (executionId && executionOf(event) !== executionId) return;
    if (delivery && event.type !== delivery && !(id && delivery === "node_messaged" && event.type === "steered")) return;
    return event;
  };
}

export function sameImages(first: ChatMessage["images"], second: ChatMessage["images"]): boolean {
  if (!first?.length || !second?.length) return !first?.length && !second?.length;
  return first.length === second.length && first.every((image, i) =>
    image.data === second[i].data && image.mimeType === second[i].mimeType);
}

export function isExecutionSteer(message: ChatMessage): message is ChatMessage & { executionId: string; delivery: "steered" } {
  return message.role === "user" && !message.plannerSteerId && !message.plannerSource &&
    message.delivery === "steered" && !!message.executionId;
}

/** A node instruction without the `[@node]` addressing prefix the bubble adds. */
export function nodeInstructionText(text: string): string {
  return text.replace(/^\[@[^\]]+\]\s*/, "").trim();
}

/** Legacy inline positions count attachment and text turns together. */
export function inlineSteerKey(message: ChatMessage): string | null {
  if (!isExecutionSteer(message)) return null;
  if (message.steerRequestId) return requestKey(message.executionId, message.steerRequestId);
  if (message.inlineSteerOrdinal === undefined) return null;
  return `${message.executionId}\u0000${nodeInstructionText(message.text)}\u0000${message.inlineSteerOrdinal}`;
}
