import type { ChatMessage, PlanningSummary, TranscriptItem } from "../types";
import { plannerLogEnd, type PlannerBranch } from "../lib/plannerHistory";
import { normalizeTranscriptProjection, type TranscriptWindow } from "./transcriptWindow";
import { stripLeadingAttachmentPrefix } from "../utils/attachmentPath";
import { plannerUserRows, plannerContentText, stripPlannerContext, type LegacyPlannerReceipts } from "./plannerText";

/** Planner inputs have no node address. Even "planner" can be a literal task ID. */
export function plannerConversationMessages(messages: readonly ChatMessage[]) {
  return messages.filter(message => !message.node);
}

/** A live continuation seeds the stream with the message being edited. The
 * first turn is already rendered as the conversation header, so drop that
 * duplicate while preserving later user turns and assistant events. */
export function withoutLiveFirstTurn<T extends { id?: string; role?: string }>(items: T[], firstId?: string): T[] {
  return firstId ? items.filter(item => !(item.role === "user" && item.id === firstId)) : items;
}

/** Resolve the pair against the mounted log, not the Run's latest attempt.
 * Local fallbacks have no owner. Projected line lengths are not raw cursors. */
export function plannerHistoryMessage(runId: string, item: TranscriptItem,
  windows: ReadonlyMap<string, TranscriptWindow>): ChatMessage {
  const { source, userTurnOffset, piMessageTimestamp, plannerSteerId, images } = item;
  const message: ChatMessage = { id: `planner-history-${item.id}`, role: "user", parentId: null,
    runId, text: item.content ?? "", images, files: item.files };
  const window = source && windows.get(source);
  if (!source || source === "planner" || !window) return message;
  if (userTurnOffset !== undefined && Number.isSafeInteger(userTurnOffset) &&
      userTurnOffset >= window.start && userTurnOffset < window.end &&
      (!normalizeTranscriptProjection(window) || item.userTurnOffsetExplicit)) {
    message.plannerSource = { planningId: source, userTurnOffset };
  }
  return { ...message, piMessageTimestamp, plannerSteerId };
}

/** Keep ownership through reconciliation: a saved opening claimed by its
 * local prompt isn't another equal-text turn available to a later prompt. */
export function recordedPlannerTurns(output: string, receipts?: LegacyPlannerReceipts) {
  const turns: { text: string; source?: string; opening: boolean; steerId?: string; timestamp?: number }[] = [];
  for (const { content, source, opening, steerId, timestamp } of plannerUserRows(output.split("\n"), receipts)) {
    const text = stripPlannerContext(plannerContentText(content)).trim();
    if (text || (Array.isArray(content) && content.some(part => part?.type === "image" &&
      typeof part.mimeType === "string" && typeof part.data === "string"))) turns.push({ text, source, opening, steerId, timestamp });
  }
  return turns;
}

export function plannerUserTurns(output: string, receipts?: LegacyPlannerReceipts): string[] {
  return recordedPlannerTurns(output, receipts).map(turn => turn.text);
}

/** A paged window can start at a steer identical to the original goal. Its
 * transport identity proves it is not the header even when the text matches. */
export function firstPlannerUserIsSteer(output: string, receipts?: LegacyPlannerReceipts): boolean {
  return !!plannerUserRows(output.split("\n"), receipts).next().value?.steerId;
}

/** Compare a local prompt with the same prompt in a planning summary or log. */
export function plannerUserTurnKey(text: string): string {
  return stripLeadingAttachmentPrefix(stripPlannerContext(text).trim());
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

/** Reconcile each handoff once. Source-owned openings (even rewritten
 * ones) and queue receipts are never also anonymous equal-text matches. */
export function projectPlannerFollowUps(messages: readonly ChatMessage[], sources: ReadonlyMap<string, string>,
  recorded: ReturnType<typeof recordedPlannerTurns>, options: {
    branch?: PlannerBranch; replay: boolean; skipFirst: boolean; live?: readonly TranscriptItem[];
  }) {
  const { branch, replay, skipFirst, live } = options;
  const claimed = new Set(sources.values());
  const remaining = new Map<string, (number | undefined)[]>();
  if (replay) for (const [index, turn] of recorded.entries()) {
    if (turn.steerId || (turn.source && plannerLogEnd(branch, turn.source) !== undefined)) continue;
    // The first visible user of a partial source might be its opening too.
    if (turn.source && (claimed.delete(turn.source) || branch?.replacements.has(turn.source))) continue;
    if (index === 0 && skipFirst) continue;
    const key = plannerUserTurnKey(turn.text);
    const times = remaining.get(key);
    if (times) times.push(turn.timestamp);
    else remaining.set(key, [turn.timestamp]);
  }
  const fallbacks = new Map<string, ChatMessage[]>();
  const followUps = messages.slice(1).filter(message => {
    if (message.plannerSteerId) return false;
    const source = sources.get(message.id);
    if (source) {
      if (plannerLogEnd(branch, source) !== undefined) return false;
      if (replay) {
        if (claimed.has(source)) fallbacks.set(source, [message]);
        return false;
      }
    }
    if (live?.some(item => item.role === "user" && item.id === message.id)) return false;
    // Anonymous legacy rows cannot acknowledge an identified submission,
    // or one that was sent after Pi had already committed that row.
    if (message.steerRequestId || message.plannerSource) return true;
    const times = remaining.get(plannerUserTurnKey(message.text));
    if (!times) return true;
    while (times.length) {
      const at = times.shift();
      if (at === undefined || message.timestamp === undefined || at >= message.timestamp) return false;
    }
    return true;
  });
  return { followUps, fallbacks };
}

/** The transcript suppresses its first user row only when that row is the
 * conversation header rendered above it. A partial window whose first row is
 * a later steer must stay visible; hiding it would drop the user's message. */
export function skipsFirstPersistedTurn(turns: readonly string[], firstTurnText?: string): boolean {
  if (!turns.length || firstTurnText === undefined) return false;
  return plannerUserTurnKey(turns[0]) === plannerUserTurnKey(firstTurnText);
}
