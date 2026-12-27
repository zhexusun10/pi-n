import { TRANSCRIPT } from "../../engine/contracts/execution.generated";
import type { TranscriptItem } from "../types";

const DeltaType = TRANSCRIPT.delta.types;

export interface ThinkingUpdate {
  type: (typeof DeltaType)["ThinkingStart" | "Thinking" | "ThinkingEnd"];
  contentIndex: number;
  delta?: string;
  // Compact frames can carry the already-generated text on thinking_start.
  content?: string | MessageContent;
}

interface MessageContent {
  type: string;
  thinking?: string;
  piNBodyOmitted?: boolean;
  piNThinkingChars?: number;
}

export interface FinalizeThinkingMeta {
  rawRange?: [number, number];
  source?: string;
  makeId?: (contentIndex: number) => string;
}

/** Captured thinking is not a disposable preview; finals may only backfill or extend it. */
function backfillThinkingContent(captured = "", incoming?: string): string {
  if (incoming?.trim() && (!captured.trim() || incoming.startsWith(captured))) return incoming;
  return captured;
}

function thinkingItem(contentIndex?: number, id?: string): TranscriptItem {
  return {
    id: id || `think_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: "thinking", role: "assistant", content: "", status: "running",
    thinkingContentIndex: contentIndex, timestamp: Date.now(),
  };
}

function blockIndex(items: TranscriptItem[], contentIndex: number | undefined, messageStart: number) {
  for (let i = items.length - 1; i >= messageStart; i--) {
    const item = items[i];
    if (item.type === "thinking" && item.thinkingContentIndex === contentIndex) return i;
  }
  return -1;
}

/** Close cards without inventing text for provider-private reasoning blocks. */
export function closeThinkingItems(items: TranscriptItem[], messageStart = 0): TranscriptItem[] {
  let next = items;
  for (let index = messageStart; index < items.length; index++) {
    const item = items[index];
    if (item.type !== "thinking" || item.status !== "running") continue;
    if (next === items) next = items.slice();
    next[index] = { ...item, status: "success" };
  }
  return next;
}

function findThinkingInsertIndex(items: TranscriptItem[], contentIndex: number | undefined, messageStart: number): number {
  const start = Math.max(0, Math.min(messageStart, items.length));
  for (let i = start; i < items.length; i++) {
    const item = items[i];
    // Any assistant text item or tool call in this message must come after thinking.
    if ((item.type === "text" && item.role !== "user") || item.type === "tool_call") {
      return i;
    }
    // Maintain ascending order of thinking items by thinkingContentIndex.
    if (contentIndex !== undefined && item.type === "thinking" && item.thinkingContentIndex !== undefined && item.thinkingContentIndex > contentIndex) {
      return i;
    }
  }
  return items.length;
}

/** One card per contentIndex within one assistant message, for live SSE and replay. */
export function updateThinkingItems(items: TranscriptItem[], update: ThinkingUpdate, messageStart = 0, id?: string): TranscriptItem[] {
  if (!Number.isSafeInteger(update.contentIndex) || update.contentIndex < 0) return items;
  let index = blockIndex(items, update.contentIndex, messageStart);
  const closed = update.type === DeltaType.ThinkingStart && index < 0 ? closeThinkingItems(items, messageStart) : items;
  const next = closed === items ? items.slice() : closed;
  if (index < 0) {
    index = findThinkingInsertIndex(next, update.contentIndex, messageStart);
    next.splice(index, 0, thinkingItem(update.contentIndex, id));
  }
  const item = { ...next[index] };
  if (update.type === DeltaType.Thinking) {
    item.content = (item.content || "") + (update.delta || "");
  } else {
    const content = typeof update.content === "string" ? update.content
      : update.content?.type === "thinking" ? update.content.thinking : undefined;
    item.content = backfillThinkingContent(item.content, content);
  }
  item.status = update.type === DeltaType.ThinkingEnd ? "success" : "running";
  next[index] = item;
  return next;
}

/** Backfill final summaries in place, never duplicate cards or match a prior turn. */
export function finalizeThinkingItems(
  items: TranscriptItem[],
  content: MessageContent[],
  messageStart = 0,
  meta?: FinalizeThinkingMeta,
): TranscriptItem[] {
  // Backfills below replace entries, so do not write into the caller's array even
  // when there was no running block to close.
  let next = closeThinkingItems(items, messageStart).slice();
  content.forEach((part, contentIndex) => {
    if (part.type !== "thinking") return;
    const index = blockIndex(next, contentIndex, messageStart);
    const omitted = Boolean(part.piNBodyOmitted);
    const charCount = typeof part.piNThinkingChars === "number" ? part.piNThinkingChars : undefined;
    if (index >= 0) {
      const mergedContent = backfillThinkingContent(next[index].content, part.thinking);
      const stillOmitted = omitted && !mergedContent.trim();
      next[index] = {
        ...next[index], thinkingContentIndex: contentIndex, status: "success",
        content: mergedContent,
        ...(meta?.source ? { source: meta.source } : {}),
        ...(meta?.rawRange && stillOmitted ? { rawRange: meta.rawRange } : {}),
        ...(stillOmitted ? { bodyOmitted: true } : {}),
        ...(charCount !== undefined ? { thinkingCharCount: charCount } : {}),
      };
    } else {
      const id = meta?.makeId?.(contentIndex);
      next = updateThinkingItems(next, { type: DeltaType.ThinkingEnd, contentIndex, content: part.thinking }, messageStart, id);
      const inserted = blockIndex(next, contentIndex, messageStart);
      if (inserted >= 0) {
        const stillOmitted = omitted && !next[inserted].content?.trim();
        next[inserted] = {
          ...next[inserted],
          ...(meta?.source ? { source: meta.source } : {}),
          ...(meta?.rawRange && stillOmitted ? { rawRange: meta.rawRange } : {}),
          ...(stillOmitted ? { bodyOmitted: true } : {}),
          ...(charCount !== undefined ? { thinkingCharCount: charCount } : {}),
        };
      }
    }
  });
  return next;
}

interface MarkdownCodeCursor {
  open?: { char: string; length: number; fence: boolean; indented: boolean; info: boolean };
  run?: { char: string; length: number };
  indent?: number; // undefined after non-whitespace on this line
  pendingTag?: string;
  closingFence?: boolean;
  escaped?: boolean;
}

export interface ThinkingTagState {
  inTagThinking: boolean;
  markdownCode?: MarkdownCodeCursor;
}

// Delay interpreting a delimiter until its run ends: even the backticks of a
// single fence can arrive in different deltas. Never rescan the reply prefix.
function advanceCode(code: MarkdownCodeCursor, char: string) {
  const { run, open } = code;
  if (run) {
    if (run.char === char) {
      run.length++;
      return;
    }
    if (!open) {
      const fence = code.indent !== undefined && run.length >= 3;
      if (fence || run.char === "`") {
        code.open = { ...run, fence, indented: (code.indent ?? 0) > 3, info: fence && run.char === "`" };
      }
    } else if (open.char === run.char) {
      // Backtick fence info cannot contain backticks: ```example``` is a span.
      if (open.info) open.fence = false;
      if (open.fence) {
        code.closingFence = code.indent !== undefined && (open.indented || code.indent <= 3) && run.length >= open.length;
      } else if (run.length === open.length) code.open = undefined;
    }
    code.run = undefined;
    code.indent = undefined;
  }
  if (char === "\n" || char === "\r") {
    if (code.closingFence) code.open = undefined;
    if (code.open) code.open.info = false;
    code.closingFence = false;
    code.indent = 0;
  } else if (char === " " || char === "\t") {
    if (code.indent !== undefined) code.indent += char === " " ? 1 : 4;
  } else {
    if (char !== "<") code.closingFence = false;
    if ((char === "`" || char === "~") && !code.escaped) {
      code.run = { char, length: 1 };
    } else code.indent = undefined;
  }
  code.escaped = !code.open && char === "\\" && !code.escaped;
}

/** Keep provider tags in wire order, but leave Markdown examples verbatim. */
export function visitThinkingTagDelta(
  delta: string, state: ThinkingTagState, visit: (part: string, thinking: boolean, ended: boolean) => void,
  complete = false,
) {
  const code = state.markdownCode ??= { indent: 0 };
  if (code.pendingTag) {
    delta = code.pendingTag + delta;
    code.pendingTag = undefined;
  }
  let start = 0;
  for (let i = 0; i < delta.length; i++) {
    advanceCode(code, delta[i]);
    if (delta[i] !== "<") continue;
    // A provider can terminate reasoning immediately after the last fence.
    if (code.open && !(state.inTagThinking && code.closingFence)) {
      code.closingFence = false;
      continue;
    }
    const short = state.inTagThinking ? "</think>" : "<think>";
    const long = state.inTagThinking ? "</thought>" : "<thought>";
    const length = delta.startsWith(short, i) ? short.length : delta.startsWith(long, i) ? long.length : 0;
    if (!length) {
      // Keep at most nine characters, never the reply prefix.
      if (!complete && delta.length - i < long.length && (short.startsWith(delta.slice(i)) || long.startsWith(delta.slice(i)))) {
        code.pendingTag = delta.slice(i);
        if (i > start) visit(delta.slice(start, i), state.inTagThinking, false);
        return;
      }
      code.closingFence = false;
      continue;
    }
    visit(delta.slice(start, i), state.inTagThinking, true);
    state.inTagThinking = !state.inTagThinking;
    code.open = undefined;
    code.closingFence = false;
    code.indent = 0;
    start = i + length;
    i = start - 1;
  }
  if (start < delta.length) visit(delta.slice(start), state.inTagThinking, false);
}

/** A terminal body backfills its own suffix and may complete a partial tag.
 * Without one (e.g. an interrupted stream), flush the prefix as literal text. */
export function finishThinkingTags(
  state: ThinkingTagState, visit: (part: string, thinking: boolean, ended: boolean) => void, terminalContent?: unknown,
) {
  const pending = state.markdownCode?.pendingTag;
  if (pending && !(Array.isArray(terminalContent) && terminalContent.some(p => p?.type === "text" && p.text))) {
    visit(pending, state.inTagThinking, true);
  }
  state.inTagThinking = false;
  state.markdownCode = undefined;
}

/** A mutable cursor spans frames. A boolean projects a self-contained message. */
export function splitThinkingTagDelta(delta: string, cursor: boolean | ThinkingTagState, visit?: (part: string, thinking: boolean) => void) {
  if (cursor === false && !delta.includes("<think>") && !delta.includes("<thought>")) {
    if (delta) visit?.(delta, false);
    return { thinkChunk: "", textChunk: delta, inTag: false };
  }
  const state = typeof cursor === "boolean" ? { inTagThinking: cursor } : cursor;
  let thinkChunk = "";
  let textChunk = "";
  const collect = (part: string, thinking: boolean) => {
    visit?.(part, thinking);
    if (thinking) thinkChunk += part;
    else textChunk += part;
  };
  visitThinkingTagDelta(delta, state, collect, typeof cursor === "boolean");
  return { thinkChunk, textChunk, inTag: state.inTagThinking };
}
