import type { ChatMessage, PlanningSummary } from "../types";
import { stripLeadingAttachmentPrefix } from "../utils/attachmentPath";
import { plannerUserRows, plannerContentText, stripPlannerContext, type LegacyPlannerReceipts } from "./plannerText";

/** A live continuation seeds the stream with the message being edited. The
 * first turn is already rendered as the conversation header, so drop that
 * duplicate while preserving later user turns and assistant events. */
export function withoutLiveFirstTurn<T extends { id?: string; role?: string }>(items: T[], firstId?: string): T[] {
  return firstId ? items.filter(item => !(item.role === "user" && item.id === firstId)) : items;
}

// Recover persisted user turns from the Planner's durable Pi JSONL. This must
// mirror the transcript parser's user-row rules: a turn is rendered from its
// `message_start` or `message_end`, and a start/end pair counts once. Counting
// only `message_end` misses a turn whose process was aborted after the start
// was flushed, so its optimistic bubble would render a second time next to the
// saved replay.
export function plannerUserTurns(output: string, receipts?: LegacyPlannerReceipts): string[] {
  const turns: string[] = [];
  for (const { content } of plannerUserRows(output.split("\n"), receipts)) {
    const text = stripPlannerContext(plannerContentText(content)).trim();
    if (text || (Array.isArray(content) && content.some(part => part?.type === "image" &&
      typeof part.mimeType === "string" && typeof part.data === "string"))) turns.push(text);
  }
  return turns;
}

/** A paged window can start at a steer identical to the original goal. Its
 * transport identity proves it is not the header even when the text matches. */
export function firstPlannerUserIsSteer(output: string, receipts?: LegacyPlannerReceipts): boolean {
  return !!plannerUserRows(output.split("\n"), receipts).next().value?.steerId;
}

/** Prompt attachments travel ahead of the user's text; editing a saved
 * turn can persist them even though the header shows only the clean text. */
function withoutAttachmentPrefix(text: string): string {
  return stripLeadingAttachmentPrefix(text);
}

/** Compare a local prompt with the same prompt in a planning summary or log. */
export function plannerUserTurnKey(text: string): string {
  return withoutAttachmentPrefix(stripPlannerContext(text).trim());
}

/** Associate cached local follow-ups only when a durable turn's goal and start
 * time identify them unambiguously. Unmatched messages remain optimistic: in
 * particular, a new duplicate instruction must not be claimed by an old turn. */
export function plannerHistoryMessageSources(
  messages: readonly ChatMessage[], turns: readonly PlanningSummary[],
  historyIds: readonly string[], reviewIds: ReadonlySet<string>,
): Map<string, string> {
  const eligible = new Set(historyIds);
  const sources = new Map<string, string>();
  const claimed = new Set<string>();
  for (let index = 1; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "user" || message.plannerSteerId || message.timestamp == null) continue;
    const next = messages.slice(index + 1).find(item => item.role === "user" && !item.plannerSteerId && item.timestamp != null);
    const candidates = turns.filter(turn => eligible.has(turn.planningId) && !reviewIds.has(turn.planningId) &&
      !claimed.has(turn.planningId) && turn.createdAt != null && turn.createdAt >= message.timestamp! &&
      (next?.timestamp == null || turn.createdAt < next.timestamp) && turn.goal != null &&
      (turn.goal || message.images?.length) &&
      plannerUserTurnKey(turn.goal) === plannerUserTurnKey(message.text));
    if (candidates.length !== 1) continue;
    sources.set(message.id, candidates[0].planningId);
    claimed.add(candidates[0].planningId);
  }
  return sources;
}

/** The transcript suppresses its first user row only when that row is the
 * conversation header rendered above it. A partial window whose first row is
 * a later steer must stay visible; hiding it would drop the user's message. */
export function skipsFirstPersistedTurn(turns: readonly string[], firstTurnText?: string): boolean {
  if (!turns.length || firstTurnText === undefined) return false;
  return plannerUserTurnKey(turns[0]) === plannerUserTurnKey(firstTurnText);
}
