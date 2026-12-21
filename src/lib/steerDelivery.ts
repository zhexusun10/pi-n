import type { ChatMessage, GraphEvent } from "../types";
import { createUuid } from "./uuid";

/** Steer delivery identity describes one submitted request. A copy that starts
 * a new turn (an edit, an activated version, or a restored branch) must not keep
 * either Planner or Node identity, or it could alias the old pending/withdrawn turn. */
export function withoutSteerIdentity<T extends ChatMessage>(message: T): T {
  if (!message.plannerSteerId && !message.steerRequestId) return message;
  const { plannerSteerId: _id, plannerSteerStatus: _status, plannerSteerError: _error, steerRequestId: _nodeId, ...rest } = message;
  return rest as T;
}

/** A live execution edit/version resend is a new delivery, not the old turn's
 * transport identity or its display occurrence. Keep history/version fields. */
export function newExecutionSteer(message: ChatMessage, executionId: string, requestId = createUuid()): ChatMessage {
  const { steerOrdinal: _ordinal, inlineSteerOrdinal: _inlineOrdinal, ...copy } = withoutSteerIdentity(message);
  return { ...copy, delivery: "steered", executionId, steerRequestId: requestId };
}

export type PlannerSteerStatus = NonNullable<ChatMessage["plannerSteerStatus"]>;
type RecordedStatus = Exclude<PlannerSteerStatus, "submitting">;
type PlannerDelivery = { submission: GraphEvent; status: RecordedStatus; receipt?: GraphEvent };

function isReceipt(status: string | undefined): status is Exclude<RecordedStatus, "submitted"> {
  return status === "queued" || status === "accepted" || status === "consumed" || status === "handled"
    || status === "failed" || status === "unknown" || status === "withdrawn";
}

/** The server owns transitions and reserves a request ID for the Run. Join
 * each committed receipt to its submission in the same Planner attempt. */
export function plannerDeliveries(events: readonly GraphEvent[], onlyId?: string) {
  const result = new Map<string, PlannerDelivery>();
  for (const event of events) {
    const id = event.request_id;
    if (!id || (onlyId !== undefined && id !== onlyId)) continue;
    if (event.type === "planner_steer_submitted") {
      result.set(id, { submission: event, status: "submitted" });
    } else if (event.type === "planner_steer_status" && isReceipt(event.status)) {
      const row = result.get(id);
      if (!row || row.submission.planning_id !== event.planning_id) continue;
      row.status = event.status;
      row.receipt = event;
    }
  }
  return result;
}

export function plannerSteerReceipt(events: readonly GraphEvent[], id?: string) {
  const row = id ? plannerDeliveries(events, id).get(id) : undefined;
  return { recorded: !!row, status: row?.status, error: row?.receipt?.error };
}

/** Who owns the text of a Planner steer send. Exactly one surface may show an
 * instruction: the composer keeps one the Planner did not record (so it can be
 * edited and resent), while a recorded submission keeps its pending card and
 * clears the input. A failed RPC is a rejection, not a delivery. */
export function plannerSteerOwner(send: { recorded: boolean; status?: string }): "composer" | "pending" {
  if (!send.recorded) return "composer";
  return send.status === "failed" ? "composer" : "pending";
}

/** Confirm only earlier execution steers. Legacy projections omitted the
 * owner on the withdrawal itself but still recorded it on the submission. */
export function withdrawnSteerSequences(events: readonly GraphEvent[]) {
  const removed = new Set<number>();
  if (!events.some(event => event.type === "steers_withdrawn")) return removed;
  const owners = new Map<number, string>();
  for (const event of events) {
    if (event.type === "steered" && event.execution_id) owners.set(event.sequence, event.execution_id);
    if (event.type !== "steers_withdrawn") continue;
    for (const sequence of event.message_sequences ?? []) {
      const owner = owners.get(sequence);
      if (owner && sequence < event.sequence && (event.execution_id === undefined || event.execution_id === owner)) {
        removed.add(sequence);
      }
    }
  }
  return removed;
}

/** The latest durable receipt wins even when the transcript is not mounted.
 * Never infer consumption from identical text or from a different execution. */
export function nodeSteerReceipts(events: readonly GraphEvent[]) {
  const receipts = new Map<string, GraphEvent>();
  for (const event of events) {
    if (event.type === "node_steer_status" && event.execution_id && event.request_id) {
      receipts.set(`${event.execution_id}\u0000${event.request_id}`, event);
    }
  }
  return (message: ChatMessage) => message.executionId && message.steerRequestId
    ? receipts.get(`${message.executionId}\u0000${message.steerRequestId}`) : undefined;
}

/** A node instruction without the `[@node]` addressing prefix the bubble adds. */
export function nodeInstructionText(text: string): string {
  return text.replace(/^\[@[^\]]+\]\s*/, "").trim();
}

/** Presentation identity also counts attachment steers, without changing the
 * text-only ordinal used for safe pause recovery. */
export function inlineSteerKey(message: ChatMessage): string | null {
  if (message.delivery !== "steered" || !message.executionId) return null;
  if (message.steerRequestId) return `${message.executionId}\u0000id:${message.steerRequestId}`;
  if (message.inlineSteerOrdinal === undefined) return null;
  return `${message.executionId}\u0000${nodeInstructionText(message.text)}\u0000${message.inlineSteerOrdinal}`;
}

/**
 * Stable identity for a steer across its optimistic card and its later durable
 * `Steered` event. Rolling back one form must also suppress the other.
 */
export function steerRollbackKey(message: ChatMessage): string | null {
  if (message.delivery !== "steered" || !message.executionId) return null;
  if (message.steerRequestId) return `${message.executionId}\u0000id:${message.steerRequestId}`;
  return `${message.executionId}\u0000${nodeInstructionText(message.text)}${message.steerOrdinal === undefined ? "" : `\u0000${message.steerOrdinal}`}`;
}
