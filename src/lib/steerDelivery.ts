import type { ChatMessage, Snapshot } from "../types";
import { isExecutionSteer, requestKey } from "./steerRecords";
import { createUuid } from "./uuid";
import { inactiveConversationExecutions } from "./runPhase";

export { isExecutionSteer, requestKey };

/** A new turn cannot also be a receipt, log cursor or occurrence of the old one. */
const deliveryFields = ["plannerSteerId", "plannerAttemptId", "plannerSteerStatus", "plannerSteerError", "steerRequestId", "steerOrdinal",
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

/** Absence can race admission. Only a scoped rejection gives the draft
 * back; a confirmed withdrawal has its own separate, replayable receipt. */
export function plannerSteerOwner(send: { recorded: boolean; status?: string }): "composer" | "pending" {
  return send.recorded && send.status === "failed" ? "composer" : "pending";
}

/** Select the current attempt in each role independently. A literal node
 * called "merger" can have the same wire name as a publication Merger. */
export function executionQueueKind(snapshot: Snapshot, node: string, id: string) {
  if (inactiveConversationExecutions(snapshot).has(id)) return;
  const owns = (items: Snapshot["executions"] = []) => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].node === node) return items[i].id === id;
    return false;
  };
  const worker = owns(snapshot.executions);
  if (worker === owns(snapshot.mergers)) return;
  return worker ? "node" : "merger";
}

export function sameImages(first: ChatMessage["images"], second: ChatMessage["images"]): boolean {
  if (!first?.length || !second?.length) return !first?.length && !second?.length;
  return first.length === second.length && first.every((image, i) =>
    image.data === second[i].data && image.mimeType === second[i].mimeType);
}

/** Legacy anonymous copies included a synthetic [@node] prefix. For matching only;
 * never transform displayed text, edit payloads or identified messages with this. */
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
