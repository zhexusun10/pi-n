import type { TranscriptItem } from "../types";
import { parseTimestampMs } from "./transcriptNotices";
import { splitThinkingTagDelta } from "./thinkingTranscript";

/** A background script can start children between two tokens of an unrelated
 * assistant message. Keep their log order without treating them as new blocks. */
export function lastMessagePartIndex(items: readonly TranscriptItem[], start: number): number {
  for (let i = items.length - 1; i >= start; i--) {
    if (!items[i].parentToolCallId) return i;
  }
  return -1;
}

/** Immutable tail update: completed history retains its object identities. */
export function appendItemDelta(
  previous: TranscriptItem[], type: "thinking" | "text", delta: string, running = true, messageStart = 0,
): TranscriptItem[] {
  if (!delta) return previous;
  const next = previous.slice();
  const index = lastMessagePartIndex(previous, messageStart);
  const last = previous[index];
  // A user turn is authored text: assistant deltas must start a new row instead
  // of growing the steer bubble they were queued behind.
  if (last && last.type === type && last.role !== "user" &&
      (type === "thinking" ? last.status === "running" && last.thinkingContentIndex == null : !last.reply)) {
    next[index] = { ...last, content: (last.content || "") + delta,
      ...(type === "thinking" ? { status: running ? "running" : "success" } : {}) };
  } else {
    if (last?.type === "thinking" && last.status === "running") next[index] = { ...last, status: "success" };
    next.push({ id: `${type}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type, role: "assistant", content: delta, status: running ? "running" : "success", timestamp: Date.now() });
  }
  return next;
}

/** Compact history can omit any suffix of the deltas. Reconcile rendered
 * bodies, never the raw tagged message with the visible-only prefix. */
export function backfillAssistantText(
  items: TranscriptItem[], start: number, fullText: string,
  makeId: (kind: "think_inline" | "text") => string = kind => `${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
) {
  const parts: { content: string; thinking: boolean }[] = [];
  const { textChunk: text, thinkChunk } = splitThinkingTagDelta(fullText, false, (content, thinking) => {
    if (content) parts.push({ content, thinking });
  });
  let captured = "", reasoning = "";
  for (let i = start; i < items.length; i++) {
    const row = items[i];
    if (row.type === "text" && row.role === "assistant" && !row.rawOutput) captured += row.content || "";
    if (row.type === "thinking" && row.thinkingContentIndex == null) reasoning += row.content || "";
  }
  if (!text.startsWith(captured)) return { text, added: "" };
  let skipText = captured.length;
  let skipThinking = thinkChunk.startsWith(reasoning) ? reasoning.length : thinkChunk.length;
  for (const { content, thinking } of parts) {
    const skip = thinking ? skipThinking : skipText;
    if (thinking) skipThinking = Math.max(0, skip - content.length);
    else skipText = Math.max(0, skip - content.length);
    // Never append an earlier thinking block after an already captured answer.
    if (skip >= content.length || (thinking && skipText)) continue;
    const suffix = content.slice(skip);
    const index = lastMessagePartIndex(items, start);
    const last = items[index];
    const extend = thinking ? skip > 0 && last?.type === "thinking" && last.thinkingContentIndex == null
      : last?.type === "text" && last.role === "assistant" && !last.rawOutput && !last.finalResponseCopy;
    if (last && extend) {
      items[index] = { ...last, content: (last.content || "") + suffix };
    } else {
      // A native thinking block can already own think_<source>_<offset>_0.
      items.push({ id: makeId(thinking ? "think_inline" : "text"), type: thinking ? "thinking" : "text", role: "assistant",
        content: suffix, timestamp: Date.now(), ...(thinking ? { status: "success" } : {}) });
    }
  }
  return { text, added: text.slice(captured.length) };
}

/** A provider can deliver the first visible answer only in its terminal frame. */
export function markFirstText(items: TranscriptItem[], start: number, timing: TranscriptItem['piNTiming']) {
  if (!timing) return;
  for (let i = start; i < items.length; i++) {
    const row = items[i];
    if (row.type === 'text' && row.role === 'assistant' && !row.rawOutput && row.content?.trim()) {
      if (!row.piNTiming) items[i] = { ...row, piNTiming: timing };
      break;
    }
  }
}

/** Attach Pi's text-only reply to its last visible block, never to a tool
 * preamble. The parser owns `items`; live React callers pass a private copy. */
export function markAssistantReply(
  items: TranscriptItem[], start: number,
  message: { timestamp?: number; durationMs?: number; stopReason?: string; content: { type: string }[] },
  visibleText: string, { executionId, entryId, receivedAt }: { executionId?: string; entryId?: string; receivedAt?: unknown },
) {
  if (!visibleText || ["toolUse", "aborted", "error"].includes(message.stopReason ?? "") ||
      message.content.some(part => part?.type === "toolCall")) return;
  const text = visibleText.trim();
  if (!text) return;
  const timestamp = Number.isSafeInteger(message.timestamp) ? message.timestamp : undefined;
  const checkpoint = entryId || timestamp !== undefined ? { executionId, entryId, timestamp } : undefined;
  // Pi's timestamp identifies the request start, not the end of the answer.
  // Pi's duration is optional. Only the recorded end or entry can replace it.
  const duration = message.durationMs;
  const completedAt = timestamp !== undefined && duration !== undefined && Number.isFinite(duration) && duration >= 0
    ? timestamp + duration : parseTimestampMs(receivedAt) || undefined;
  for (let index = items.length - 1; index >= start; index--) {
    const row = items[index];
    if (row.type !== "text" || row.role !== "assistant" || !row.content?.trim() || row.rawOutput) continue;
    items[index] = { ...row, reply: { text, checkpoint, completedAt } };
    break;
  }
}
