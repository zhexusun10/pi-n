import type { ChatMessage, GraphEvent } from "../types";
import { nodeInstructionText } from "./steerDelivery";

export type Position = { inlineSteerOrdinal: number; steerOrdinal?: number };

export function textKey(executionId: string, text: string) {
  return `${executionId}\u0000${nodeInstructionText(text)}`;
}

// The inline transcript counts attachments. Text-only pause recovery cannot
// verify them. Both counters advance in the same submission order.
export function positionCounter() {
  const counts = new Map<string, { inline: number; text: number }>();
  return (key: string, attachments: boolean, prior?: ChatMessage): Position => {
    const count = counts.get(key) ?? { inline: 0, text: 0 };
    const inlineSteerOrdinal = prior?.inlineSteerOrdinal ?? count.inline;
    count.inline = Math.max(count.inline, inlineSteerOrdinal + 1);
    const steerOrdinal = attachments ? undefined : prior?.steerOrdinal ?? count.text;
    if (steerOrdinal !== undefined) count.text = Math.max(count.text, steerOrdinal + 1);
    counts.set(key, count);
    return { inlineSteerOrdinal, steerOrdinal };
  };
}

export function numberSteers(messages: readonly ChatMessage[]): ChatMessage[] {
  const position = positionCounter();
  return messages.map(message => {
    if (message.delivery !== "steered" || !message.executionId) return message;
    const pos = position(textKey(message.executionId, message.text), !!(message.images?.length || message.files?.length), message);
    return pos.inlineSteerOrdinal === message.inlineSteerOrdinal && pos.steerOrdinal === message.steerOrdinal
      ? message : { ...message, ...pos };
  });
}

/** Optimistic submissions use raw event positions. Recall renumbering is
 * a projection only, so it never changes the next accepted position. */
export function nextSteerPosition(events: readonly GraphEvent[], messages: readonly ChatMessage[],
  executionId: string, message: ChatMessage): Position {
  const next = positionCounter();
  const key = textKey(executionId, message.text);
  const accepted = new Set<string>();
  for (const event of events) {
    if (event.type !== "steered" || event.execution_id !== executionId) continue;
    if (event.request_id) accepted.add(event.request_id);
    if (textKey(executionId, event.instruction ?? "") === key) next(key, !!event.images?.length);
  }
  for (const prior of messages) {
    if (prior.delivery !== "steered" || prior.executionId !== executionId ||
      (prior.steerRequestId ? accepted.has(prior.steerRequestId) : prior.inlineSteerOrdinal === undefined) ||
      textKey(executionId, prior.text) !== key) continue;
    next(key, !!(prior.images?.length || prior.files?.length), prior);
  }
  return next(key, !!(message.images?.length || message.files?.length));
}
