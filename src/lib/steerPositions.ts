import type { ChatMessage, GraphEvent } from "../types";
import { isExecutionSteer, nodeInstructionText } from "./steerDelivery";

export type Position = { inlineSteerOrdinal: number; steerOrdinal?: number };

export function textKey(executionId: string, text: string) {
  return `${executionId}\u0000${nodeInstructionText(text)}`;
}

// Only anonymous history needs occurrences. Tagged rows occupy no legacy slot.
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
    if (message.steerRequestId || !isExecutionSteer(message)) return message;
    const pos = position(textKey(message.executionId, message.text), !!(message.images?.length || message.files?.length), message);
    return pos.inlineSteerOrdinal === message.inlineSteerOrdinal && pos.steerOrdinal === message.steerOrdinal
      ? message : { ...message, ...pos };
  });
}

/** Older clients counted raw submissions. Never give a new request a
 * second identity, or scan history on the normal send path. */
export function nextSteerPosition(events: readonly GraphEvent[], messages: readonly ChatMessage[],
  executionId: string, message: ChatMessage): Partial<Position> {
  if (message.steerRequestId) return {};
  const next = positionCounter();
  const key = textKey(executionId, message.text);
  for (const event of events) {
    if (event.type === "steered" && !event.request_id && event.execution_id === executionId &&
        textKey(executionId, event.instruction ?? "") === key) next(key, !!event.images?.length);
  }
  for (const prior of messages) {
    if (prior.steerRequestId || prior.delivery !== "steered" || prior.executionId !== executionId ||
        prior.inlineSteerOrdinal === undefined || textKey(executionId, prior.text) !== key) continue;
    next(key, !!(prior.images?.length || prior.files?.length), prior);
  }
  return next(key, !!(message.images?.length || message.files?.length));
}
