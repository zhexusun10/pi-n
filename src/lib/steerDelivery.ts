import type { ChatMessage, Snapshot } from "../types";
import { isExecutionSteer, requestKey } from "./steerRecords";
import { createUuid } from "./uuid";

export { isExecutionSteer, requestKey };

/** A new turn cannot also be a receipt, log cursor or occurrence of the old one. */
const deliveryFields = ["plannerSteerId", "plannerAttemptId", "plannerSteerStatus", "plannerSteerError", "steerRequestId",
  "executionId", "mergerPredecessorId", "userTurnOffset", "piMessageTimestamp", "plannerSource", "delivery", "pendingExecution", "pendingSequence"] as const;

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

/** A late HTTP reply carries the text, not permission to install it in a
 * newer revision. Only the current projection can bind this exact claim. */
export function ownsStoppedDraft(snapshot: Snapshot, node: string, id: string, requestId: string, merger?: boolean) {
  return snapshot.deliveryFacts?.stoppedQueues.some(owner => owner.executionId === id && owner.node === node &&
    owner.recoveredBy === requestId && (merger === undefined || owner.merger === merger)) === true;
}

export function sameImages(first: ChatMessage["images"], second: ChatMessage["images"]): boolean {
  if (!first?.length || !second?.length) return !first?.length && !second?.length;
  return first.length === second.length && first.every((image, i) =>
    image.data === second[i].data && image.mimeType === second[i].mimeType);
}

export function inlineSteerKey(message: ChatMessage): string | null {
  return isExecutionSteer(message) && message.steerRequestId
    ? requestKey(message.executionId, message.steerRequestId) : null;
}
