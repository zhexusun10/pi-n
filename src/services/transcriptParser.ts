import type { ImageAttachment, TranscriptItem } from "../types";
import { utf8Bytes } from "../lib/BoundedLruCache";
import { extensionErrorText } from "./extensionErrors";
import { matchRequestedUserTurn, restoreLegacyPlannerMessage, type LegacyPlannerSteers, plannerMessageSteerId, plannerContentText, stripPlannerContext } from "./plannerText";
import { closeThinkingItems, finalizeThinkingItems, finishThinkingTags, updateThinkingItems, visitThinkingTagDelta, type ThinkingTagState } from "./thinkingTranscript";
import { createCompactionTranscriptItem, extractCompactionInfo } from "./compactionEvent";
import {
  appendOrMergeNoticeItem,
  collectAssistantMessageNotices,
  collectCacheWarmNotice,
  parseTimestampMs,
  resetNoticeCacheTracking,
  type NoticeTrackerState,
} from "./transcriptNotices";
import { recordedNestedTools } from "./codeModeGroups";
import { codeModeOwners, isActiveCodeModeScript } from "./codeModeOwners";
import { toolReadImage, truncateToolArgs } from "./toolOutput";
import { finalToolCallIds, findToolCallIndex, laterToolPhase, pruneToolPlaceholders, toolNameUpdate, type ToolCallPhase } from "./toolCallUpdates";
import { toolOutcome } from "./toolOutcome";
import { settleInterruptedItems } from "./transcriptSettle";
import { backfillAssistantText, lastMessagePartIndex, markAssistantReply, markFirstText } from "./transcriptUpdates";

function imageContent(content: unknown): ImageAttachment[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const images = content.filter((part: any) => part?.type === "image" && typeof part.mimeType === "string" && typeof part.data === "string");
  return images.length ? images : undefined;
}

/** Parse state shared by the incremental parser and its callers. */
export interface ParseTranscriptChunkState extends ThinkingTagState {
  source: string;
  byteOffset: number;
  leadingFragment: boolean;
  inFinalResponse: boolean;
  finalResponseSuppressed: boolean;
  seenFirstUser: boolean;
  pendingUserStart: boolean;
  assistantStartIndex: number;
  /** Strongest boundary in this window, including events that emit no row. */
  settleBoundary?: "turn" | "execution";
  /** The window starts mid-reply: its first message_end also settles
   * tool placeholders on older pages. null marks a different boundary. */
  leadingToolIds?: Set<string> | null;
  userMessageStarts: Set<string>;
  compacting: boolean;
  noticeTracker?: NoticeTrackerState;
}

// The runtime adds a trailing newline around its plain-text fallback. Ignore
// that framing, but preserve Markdown's meaningful internal whitespace.
function finalResponseText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

/** Shared by incremental replay and transcript regression tests. */
export interface TranscriptParseOptions {
  showUserTurns: boolean;
  skipFirstUser: boolean;
  /** Skip a user turn that appears at the start of an execution log before any
   * assistant output, so a steer matching the opening task text never replays
   * the execution's own opening prompt. */
  skipLeadingUserTurn?: boolean;
  /** When set, only these normalized user texts become transcript rows. Node
   * transcripts use it to render steers inline without replaying the task and
   * continuation turns that the conversation chrome already owns. */
  userTurnTexts?: readonly string[];
  /** Authoritative request IDs for steers rendered inline even if a Pi
   * extension or prompt template rewrites the user message text. */
  userTurnRequestIds?: readonly string[];
  /** Confirmed legacy Planner deliveries for just this planning revision. */
  legacyPlannerSteers?: LegacyPlannerSteers;
  /** Execution attempt owning tool calls parsed from this transcript. */
  executionId?: string;
}

function parseRawRange(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [start, end] = value;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return undefined;
  return [start, end];
}

/** Shared by incremental replay and transcript regression tests. */
export function parseTranscriptChunkLines(
  lines: string[],
  currentItems: TranscriptItem[],
  pendingTools: Map<string, TranscriptItem>,
  state: ParseTranscriptChunkState,
  options: TranscriptParseOptions,
  tailItems?: TranscriptItem[],
): { currentItems: TranscriptItem[]; endByteOffset: number; endSource: string } {
  let lineOffset = state.byteOffset;
  let localId = 0;
  const rowId = (type: string) => `${type}_${state.source}_${lineOffset}_${localId++}`;
  let noticeTracker: NoticeTrackerState = (state.noticeTracker ??= {});

  const appendAssistantPart = (part: string, thinking: boolean, ended: boolean) => {
    const index = lastMessagePartIndex(currentItems, state.assistantStartIndex);
    const last = currentItems[index];
    if (thinking) {
      const status = ended ? "success" : "running";
      if (last?.type === "thinking" && last.status === "running" && last.thinkingContentIndex == null) {
        currentItems[index] = { ...last, content: (last.content || "") + part, status };
      } else if (part) {
        currentItems.push({ id: rowId("think"), type: "thinking", role: "assistant", content: part, status, timestamp: Date.now() });
      }
    } else if (part) {
      currentItems = closeThinkingItems(currentItems, state.assistantStartIndex);
      if (last?.type === "text" && last.role === "assistant" && !last.rawOutput) {
        currentItems[index] = { ...last, content: (last.content || "") + part };
      } else {
        currentItems.push({ id: rowId("text"), type: "text", role: "assistant", content: part, timestamp: Date.now() });
      }
    }
  };
  const resetThinkingTags = () => finishThinkingTags(state, appendAssistantPart);

  // An interrupt-and-send can start another turn in the *same* process
  // without a tool_execution_end. Only settle rows parsed up to this boundary,
  // never a later live card in a retained tail.
  const settleTurn = (boundary: "turn" | "execution" = "turn") => {
    resetThinkingTags();
    if (state.settleBoundary !== "execution") state.settleBoundary = boundary;
    const settled = settleInterruptedItems(currentItems, boundary);
    if (settled !== currentItems) {
      for (const item of settled) {
        if (item.status === "interrupted" && item.toolCallId) pendingTools.delete(item.toolCallId);
      }
      currentItems = settled;
    }
    state.assistantStartIndex = currentItems.length;
  };

  const appendNotices = (notices: ReturnType<typeof collectAssistantMessageNotices>, ts?: unknown) => {
    if (!notices.length) return;
    const parsedTs = typeof ts === "number" && Number.isFinite(ts) && ts > 0
      ? ts
      : typeof ts === "string" ? (Date.parse(ts) || Date.now()) : Date.now();
    for (const notice of notices) {
      currentItems = appendOrMergeNoticeItem(currentItems, rowId("notice"), notice, parsedTs);
    }
  };

  const appendFinalResponseLine = (line: string) => {
    if (state.finalResponseSuppressed) return;
    // Cold tails can contain only this copy. Keep Markdown state across lines,
    // but a tag cannot straddle a newline, even on the final line.
    let visible = "";
    visitThinkingTagDelta(state.markdownCode ? "\n" + line : line, state, (part, thinking) => {
      if (!thinking) visible += part;
    }, true);
    if (!visible) return;
    const lastItem = currentItems.at(-1);
    if (lastItem?.finalResponseCopy?.source === state.source) {
      lastItem.content = (lastItem.content || "") + visible;
    } else {
      currentItems.push({
        id: rowId("text"), type: "text", role: "assistant", content: visible,
        finalResponseCopy: { source: state.source, offset: lineOffset }, timestamp: Date.now(),
      });
    }
  };

  const retireFinalResponseCopy = (text: string) => {
    if (!tailItems || !text.trim()) return;
    let normalized: string | undefined;
    for (let index = tailItems.length - 1; index >= 0; index--) {
      const item = tailItems[index];
      const copy = item.finalResponseCopy;
      if (!copy || copy.source !== state.source || copy.offset <= lineOffset) continue;
      normalized ??= finalResponseText(text);
      if (finalResponseText(item.content || "") === normalized) tailItems.splice(index, 1);
    }
  };

  const addToolCall = (
    toolCallId: string | undefined,
    toolName: string,
    args: Record<string, any>,
    status: "running" | "success" = "running",
    flaggedTruncated = false,
    contentIndex?: number,
    phase?: ToolCallPhase,
    argsMeta?: { parentToolCallId?: string; restoreStart?: boolean; rawArgsRange?: [number, number]; argsOmitted?: boolean;
      delivery?: TranscriptItem["toolDelivery"] },
  ) => {
    const boundedArgs = truncateToolArgs(args);
    args = boundedArgs.args;
    const argsTruncated = flaggedTruncated || boundedArgs.truncated;
    const parent = argsMeta?.parentToolCallId ? { parentToolCallId: argsMeta.parentToolCallId } : {};
    const nextArgsOmitted = argsMeta?.argsOmitted;
    const nextRawArgsRange = argsMeta?.argsOmitted ? argsMeta.rawArgsRange : undefined;
    if (toolCallId && tailItems) {
      const existingInTail = tailItems.find(item => item.type === "tool_call" && item.toolCallId === toolCallId);
      if (existingInTail) {
        const hasArgs = Object.keys(args).length > 0;
        const argsOmitted = nextArgsOmitted === true
          ? true
          : (hasArgs ? (nextArgsOmitted ?? existingInTail.argsOmitted) : existingInTail.argsOmitted);
        const rawArgsRange = nextRawArgsRange ?? existingInTail.rawArgsRange;
        const bodyOmitted = Boolean(argsOmitted || existingInTail.resultOmitted);
        const updated = {
          ...existingInTail, ...parent,
          toolName: toolNameUpdate(existingInTail.toolName, toolName),
          args: hasArgs ? args : existingInTail.args,
          argsTruncated: existingInTail.argsTruncated || argsTruncated || undefined,
          toolPhase: laterToolPhase(existingInTail.toolPhase, phase),
          toolDelivery: existingInTail.toolDelivery ?? argsMeta?.delivery,
          status: existingInTail.result !== undefined || existingInTail.status === "interrupted" ? existingInTail.status : status,
          ...(state.source ? { source: state.source } : {}),
          ...(options.executionId ? { executionId: options.executionId } : {}),
          ...(rawArgsRange ? { rawArgsRange } : {}),
          ...(argsOmitted ? { argsOmitted: true } : { argsOmitted: undefined }),
          ...(bodyOmitted ? { bodyOmitted: true } : { bodyOmitted: undefined }),
        };
        const tailIndex = tailItems.indexOf(existingInTail);
        // Concurrent children can finish in reverse order and background jobs
        // can finish after a steer. Restore the original launch position.
        if (argsMeta?.restoreStart) {
          tailItems.splice(tailIndex, 1);
          currentItems.push(updated);
        } else {
          tailItems[tailIndex] = updated;
        }
        if (updated.status === "running") pendingTools.set(toolCallId, updated);
        else pendingTools.delete(toolCallId);
        return updated;
      }
    }
    const existingIndex = findToolCallIndex(currentItems, toolCallId || undefined, contentIndex, state.assistantStartIndex);
    const existing = existingIndex >= 0 ? currentItems[existingIndex] : undefined;
    const nextPhase = laterToolPhase(existing?.toolPhase, phase);
    const hasArgs = Object.keys(args).length > 0;
    const argsOmitted = nextArgsOmitted === true
      ? true
      : existing
        ? (hasArgs ? (nextArgsOmitted ?? existing.argsOmitted) : existing.argsOmitted)
        : nextArgsOmitted;
    const rawArgsRange = nextRawArgsRange ?? existing?.rawArgsRange;
    const bodyOmitted = Boolean(argsOmitted || existing?.resultOmitted);
    const item = existing
      ? { ...existing, ...parent, toolName: toolNameUpdate(existing.toolName, toolName),
          toolCallId: toolCallId || existing.toolCallId, toolContentIndex: contentIndex ?? existing.toolContentIndex,
          toolPhase: nextPhase, toolDelivery: existing.toolDelivery ?? argsMeta?.delivery,
          args: hasArgs ? args : existing.args,
          argsTruncated: existing.argsTruncated || argsTruncated || undefined,
          status: existing.result !== undefined || existing.status === "interrupted" ? existing.status : status,
          ...(state.source ? { source: state.source } : {}),
          ...(options.executionId ? { executionId: options.executionId } : {}),
          ...(rawArgsRange ? { rawArgsRange } : {}),
          ...(argsOmitted ? { argsOmitted: true } : { argsOmitted: undefined }),
          ...(bodyOmitted ? { bodyOmitted: true } : { bodyOmitted: undefined }) }
      : {
          id: toolCallId || rowId("tool"), ...parent,
          type: "tool_call" as const, toolName, toolCallId: toolCallId || undefined, toolContentIndex: contentIndex,
          toolPhase: phase, toolDelivery: argsMeta?.delivery, args, status, timestamp: Date.now(), argsTruncated: argsTruncated || undefined,
          ...(state.source ? { source: state.source } : {}),
          ...(options.executionId ? { executionId: options.executionId } : {}),
          ...(rawArgsRange ? { rawArgsRange } : {}),
          ...(argsOmitted ? { argsOmitted: true } : {}),
          ...(bodyOmitted ? { bodyOmitted: true } : {}),
        };
    if (existing) currentItems[currentItems.indexOf(existing)] = item;
    else currentItems.push(item);
    if (toolCallId && item.status === "running") pendingTools.set(toolCallId, item);
    else if (toolCallId) pendingTools.delete(toolCallId);
    return item;
  };

  const settleToolCall = (
    toolCallId: string | undefined,
    toolName: string,
    result: any,
    isError: boolean,
    durationMs?: number,
    resultMeta?: {
      parentToolCallId?: string;
      codeModeChildren?: TranscriptItem[];
      rawResultRange?: [number, number];
      resultOmitted?: boolean;
      truncated?: boolean;
      subcommandWarning?: boolean;
      fileEvidence?: unknown;
    },
  ) => {
    let matched: TranscriptItem | undefined;
    let inTail = false;
    if (toolCallId) {
      matched = currentItems.find(item => item.type === "tool_call" && item.toolCallId === toolCallId);
      if (!matched && tailItems) {
        matched = tailItems.find(item => item.type === "tool_call" && item.toolCallId === toolCallId);
        if (matched) inTail = true;
      }
    } else {
      matched = [...currentItems].reverse().find(item => item.type === "tool_call" && item.toolName === toolName && item.status === "running");
      if (!matched && tailItems) {
        matched = [...tailItems].reverse().find(item => item.type === "tool_call" && item.toolName === toolName && item.status === "running");
        if (matched) inTail = true;
      }
    }
    if (!matched) {
      matched = addToolCall(toolCallId, toolName, {});
    }

    const outcome = toolOutcome({ toolName, isError, result, durationMs,
      parentToolCallId: resultMeta?.parentToolCallId }, matched.toolName);
    const restored = outcome.apply(matched, resultMeta?.fileEvidence, resultMeta?.codeModeChildren);
    if (outcome.keepsBody(matched)) {
      if (inTail && tailItems) {
        tailItems.splice(tailItems.indexOf(matched), 1);
        currentItems.push(restored);
      } else {
        currentItems[currentItems.indexOf(matched)] = restored;
      }
      return;
    }
    const resultOmitted = Boolean(resultMeta?.resultOmitted && !restored.result);
    const previousRange = result?.piNResultBody || matched.toolBodyKind === "receipt" ? undefined : matched.rawResultRange;
    const rawResultRange = resultOmitted ? (previousRange ?? resultMeta?.rawResultRange) : undefined;
    const bodyOmitted = Boolean(matched.argsOmitted || resultOmitted);
    const updated = {
      ...restored,
      truncated: restored.status !== "background" && !!(restored.truncated || resultMeta?.truncated),
      ...(state.source ? { source: state.source } : {}),
      rawResultRange,
      ...(resultOmitted ? { resultOmitted: true } : { resultOmitted: undefined }),
      ...(bodyOmitted ? { bodyOmitted: true } : { bodyOmitted: undefined }),
      ...(resultMeta?.subcommandWarning ? { subcommandWarning: true } : {}),
    };
    if (inTail && tailItems) {
      tailItems[tailItems.indexOf(matched)] = updated;
    } else {
      currentItems[currentItems.indexOf(matched)] = updated;
    }
    if (toolCallId) pendingTools.delete(toolCallId);
  };

  const execution = options.executionId !== undefined || options.userTurnRequestIds !== undefined;
  // A full export can contain thousands of tagged users in a single log.
  // Do not build either lookup on assistant-only streaming chunks.
  let ids: Set<string> | undefined;
  let texts: Set<string> | undefined;
  const requestedText = (text: string) => matchRequestedUserTurn(text,
    options.userTurnTexts && (texts ??= new Set(options.userTurnTexts)));
  const userCursor = (offset: unknown) => {
    const explicit = typeof offset === "number";
    const userTurnOffset = explicit ? offset : lineOffset;
    return { ...(!execution && { source: state.source }), userTurnOffset, userTurnOffsetExplicit: explicit };
  };

  const pushSessionMessage = (
    message: any, entryId?: string, explicitOffset?: number, envelopeRawRange?: [number, number],
    isLeadingFragment = false, entryTimestamp?: unknown,
  ) => {
    if (!message || typeof message !== "object") return;
    if (message.role === "user") {
      settleTurn();
      if (!options.showUserTurns) return;
      if (options.skipLeadingUserTurn && !state.seenFirstUser && !isLeadingFragment && currentItems.length === 0) {
        state.seenFirstUser = true;
        return;
      }
      const user = restoreLegacyPlannerMessage(message, options.legacyPlannerSteers);
      const steerId = plannerMessageSteerId(user);
      const rawText = stripPlannerContext(plannerContentText(user.content)).trim();
      const id = entryId && (execution ? `session_user_${entryId}` : `session_user_${state.source}_${entryId}`);
      if (id && currentItems.some(item => item.id === id)) return;
      const images = imageContent(user.content);
      const text = requestedText(rawText);
      if (text === null || (!text && !images)) return;
      const first = !state.seenFirstUser;
      state.seenFirstUser = true;
      if (first && options.skipFirstUser) return;
      currentItems.push({
        id: steerId ? `msg-${steerId}` : id || `session_user_${rowId("user")}`, type: "text", role: "user",
        content: text, ...userCursor(explicitOffset), images,
        ...(steerId ? { plannerSteerId: steerId } : {}),
        piMessageTimestamp: typeof message.timestamp === "number" ? message.timestamp : undefined,
        timestamp: parseTimestampMs(message.timestamp) || parseTimestampMs(entryTimestamp),
      });
      return;
    }
    if (message.role === "toolResult") {
      const result = { content: message.content, details: message.details, piNResultBody: message.piNResultBody };
      const rawResultRange = parseRawRange(message.piNRawRange) ?? envelopeRawRange;
      settleToolCall(message.toolCallId, message.toolName || "tool", result, !!message.isError, message.durationMs, {
        parentToolCallId: message.parentToolCallId,
        codeModeChildren: recordedNestedTools(message),
        rawResultRange,
        resultOmitted: Boolean(message.piNBodyOmitted),
        truncated: Boolean(message.piNTruncated),
        subcommandWarning: Boolean(message.piNSubcommandWarning),
        fileEvidence: message,
      });
      return;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content)) return;
    resetThinkingTags();
    currentItems = closeThinkingItems(currentItems);
    state.assistantStartIndex = currentItems.length;
    message.content.forEach((part: any, contentIndex: number) => {
      if (part?.type === "toolCall") {
        addToolCall(part.id, part.name || "tool", part.arguments || {}, "running", !!part.argsTruncated, contentIndex, undefined, {
          rawArgsRange: envelopeRawRange,
          argsOmitted: Boolean(part.piNBodyOmitted),
        });
      } else if (part?.type === "thinking") {
        // Keep blocks whose text was private or encrypted: their card explains
        // that this reasoning produced no visible content.
        const thinkingText = typeof part.thinking === "string" ? part.thinking : "";
        const omitted = Boolean(part.piNBodyOmitted && !thinkingText.trim());
        currentItems.push({
          id: rowId("think"), type: "thinking", role: "assistant",
          thinkingContentIndex: contentIndex,
          content: thinkingText, status: "success", timestamp: Date.now(),
          ...(state.source ? { source: state.source } : {}),
          ...(omitted && envelopeRawRange ? { rawRange: envelopeRawRange } : {}),
          ...(omitted ? { bodyOmitted: true } : {}),
          ...(typeof part.piNThinkingChars === "number" ? { thinkingCharCount: part.piNThinkingChars } : {}),
        });
      } else if (part?.type === "text" && typeof part.text === "string" && part.text) {
        visitThinkingTagDelta(part.text, state, appendAssistantPart);
      }
    });
    resetThinkingTags();
    currentItems = closeThinkingItems(currentItems, state.assistantStartIndex);
    const visible = currentItems.slice(state.assistantStartIndex).filter(row => row.type === "text").map(row => row.content).join("");
    retireFinalResponseCopy(visible);
    markAssistantReply(currentItems, state.assistantStartIndex, message, visible, {
      executionId: options.executionId, entryId, receivedAt: entryTimestamp,
    });
    if (message.stopReason === "aborted" || message.stopReason === "error") settleTurn();
    appendNotices(collectAssistantMessageNotices(noticeTracker, message), message.timestamp);
    // A session entry is already complete; a following RPC reply owns its own timing and checkpoint.
    state.assistantStartIndex = currentItems.length;
  };

  for (const rawLine of lines) {
    lineOffset = state.byteOffset;
    state.byteOffset += utf8Bytes(rawLine) + 1;
    localId = 0;
    const line = rawLine.trim();
    if (!line && !state.inFinalResponse) continue;
    const leadingFragment = state.leadingFragment;
    state.leadingFragment = false;
    let parsedJson = false;
    try {
      const event = JSON.parse(line);
      // Final response is the terminal plain-text suffix of an execution, not
      // JSONL. Even valid JSON (including event-shaped examples) is Markdown
      // content here; only an explicit source boundary can resume event parsing.
      if (state.inFinalResponse && event?.type !== "pi_n_planning_source") {
        appendFinalResponseLine(rawLine);
        continue;
      }
      parsedJson = true;
      if (!event || typeof event !== "object") continue;
      if (state.leadingToolIds === undefined && (event.type === "message_start" || event.type === "message" ||
          event.type === "agent_end" || event.type === "agent_settled" || event.type === "pi_n_process_started" ||
          event.type === "pi_n_process_exited" || event.type === "pi_n_planning_source" ||
          (event.type === "message_end" && event.message?.role !== "assistant"))) state.leadingToolIds = null;
      if (event.type === "pi_n_planning_source") {
        resetThinkingTags();
        state.source = event.planningId || "planner";
        state.pendingUserStart = false;
        state.userMessageStarts.clear();
        state.byteOffset = event.startOffset ?? 0;
        state.leadingFragment = state.byteOffset > 0;
        state.inFinalResponse = false;
        state.finalResponseSuppressed = false;
        currentItems = closeThinkingItems(currentItems);
        state.assistantStartIndex = currentItems.length;
        noticeTracker = {};
        state.noticeTracker = noticeTracker;
        continue;
      }
      state.inFinalResponse = false;
      state.finalResponseSuppressed = false;

      if ((event.type === "message_start" || event.type === "message_end") && event.message?.role === "user") {
        settleTurn();
        if (!options.showUserTurns) continue;
        // As in execution_request_id, a Planner user is not evidence for
        // an execution, even if its transport ID names a real request.
        if (execution && Object.hasOwn(event.message, "piNPlannerSteerId")) continue;
        const messageId = event.message.id;
        const user = restoreLegacyPlannerMessage(event.message, options.legacyPlannerSteers);
        const steerId = plannerMessageSteerId(user);
        // Only execution logs use the outer request ID as delivery evidence.
        // A legacy Planner derived that field from arbitrary prompt text.
        const piNRequestId = execution && typeof event.piNRequestId === "string" && event.piNRequestId
          ? event.piNRequestId : undefined;
        if (!piNRequestId && options.skipLeadingUserTurn && !state.seenFirstUser && !leadingFragment && currentItems.length === 0) {
          if (event.type === "message_start") {
            state.pendingUserStart = true;
            if (messageId) state.userMessageStarts.add(messageId);
          } else {
            state.pendingUserStart = false;
          }
          state.seenFirstUser = true;
          continue;
        }
        const content = user.content;
        const rawDisplay = stripPlannerContext(plannerContentText(content)).trim();
        if (event.type === "message_end") {
          if (state.pendingUserStart || (messageId && state.userMessageStarts.has(messageId))) {
            state.pendingUserStart = false;
            continue;
          }
        }
        const matchedById = !!piNRequestId && (!options.userTurnRequestIds ||
          (ids ??= new Set(options.userTurnRequestIds)).has(piNRequestId));
        const display = piNRequestId ? (matchedById ? rawDisplay : null) : requestedText(rawDisplay);
        if (display === null) continue;
        if (event.type === "message_start") {
          state.pendingUserStart = true;
          if (messageId) state.userMessageStarts.add(messageId);
        }
        const first = !state.seenFirstUser;
        state.seenFirstUser = true;
        if (first && options.skipFirstUser) continue;
        const images = imageContent(content);
        if (display.trim() || images || matchedById) currentItems.push({
          id: piNRequestId ? `steer_${piNRequestId}` : steerId ? `msg-${steerId}` : execution && messageId ? `user_${messageId}` : rowId("user"),
          type: "text", role: "user", content: display, ...userCursor(event.piNByteOffset), steerRequestId: piNRequestId,
          ...(steerId && !execution ? { plannerSteerId: steerId } : {}),
          ...(!execution && first && event.type === "message_end" ? { plannerUserEnd: true } : {}),
          piMessageTimestamp: typeof event.message.timestamp === "number" ? event.message.timestamp : undefined,
          images, timestamp: parseTimestampMs(event.message.timestamp) || parseTimestampMs(event.timestamp),
        });
        continue;
      }

      if (event.type === "extension_error") {
        currentItems.push({ id: rowId("extension_error"), type: "system", role: "assistant",
          content: extensionErrorText(event), isError: true, timestamp: Date.now() });
        continue;
      }

      if (event.type === "message") {
        if (!execution && event.message?.role === "user") state.pendingUserStart = false;
        pushSessionMessage(event.message, event.id, event.piNByteOffset, parseRawRange(event.piNRawRange), leadingFragment, event.timestamp);
        continue;
      }

      if (event.type === "message_start" && event.message?.role === "assistant") {
        resetThinkingTags();
        currentItems = closeThinkingItems(currentItems);
        state.assistantStartIndex = currentItems.length;
        continue;
      }

      const thinkingEvent = event.assistantMessageEvent;
      if (event.type === "message_update" && thinkingEvent?.type === "toolcall_start") {
        currentItems = closeThinkingItems(currentItems, state.assistantStartIndex);
        resetThinkingTags();
        const tool = thinkingEvent.partial?.content?.[thinkingEvent.contentIndex];
        addToolCall(thinkingEvent.id || tool?.id, thinkingEvent.toolName || tool?.name || "tool", thinkingEvent.arguments || tool?.arguments || {},
          "running", !!(thinkingEvent.argsTruncated || tool?.argsTruncated), thinkingEvent.contentIndex, "generating");
        continue;
      }

      if (event.type === "message_update" && thinkingEvent?.type === "toolcall_end" && thinkingEvent.toolCall) {
        currentItems = closeThinkingItems(currentItems, state.assistantStartIndex);
        resetThinkingTags();
        const tool = thinkingEvent.toolCall;
        addToolCall(tool.id, tool.name || "tool", tool.arguments || {}, "running", !!tool.argsTruncated, thinkingEvent.contentIndex, "pending", {
          rawArgsRange: parseRawRange(event.piNRawRange),
          argsOmitted: Boolean(tool.piNBodyOmitted),
        });
        continue;
      }

      if (event.type === "message_update" &&
        ["thinking_start", "thinking_delta", "thinking_end"].includes(thinkingEvent?.type)) {
        const thinkId = rowId("think");
        currentItems = updateThinkingItems(currentItems, thinkingEvent, state.assistantStartIndex, thinkId);
        continue;
      }

      if (event.type === "message_update" && thinkingEvent?.type === "text_delta") {
        visitThinkingTagDelta(thinkingEvent.delta || "", state, appendAssistantPart);
        markFirstText(currentItems, state.assistantStartIndex, event.piNTiming);
        continue;
      }

      if (event.type === "pi_n_bash_backgrounded") {
        if (event.toolCallId) addToolCall(event.toolCallId, "bash", {}, "running", false, undefined, "executing",
          { restoreStart: true, delivery: "background" });
        continue;
      }

      // A bounded tail can open in the middle of a long-running tool. Progress
      // still identifies its card even when the start is many megabytes earlier.
      // Do not accumulate cumulative partialResult snapshots as transcript rows.
      if (event.type === "tool_execution_update") {
        addToolCall(event.toolCallId, event.toolName || "tool", event.args || {}, "running", !!event.argsTruncated, undefined, "executing", {
          parentToolCallId: event.parentToolCallId,
        });
        continue;
      }

      // Tool execution start
      if (event.type === "tool_execution_start") {
        if (!event.parentToolCallId) {
          currentItems = closeThinkingItems(currentItems);
          resetThinkingTags();
        }
        addToolCall(event.toolCallId, event.toolName || "tool", event.args || {}, "running", !!event.argsTruncated, undefined, "executing", {
          parentToolCallId: event.parentToolCallId,
          restoreStart: Boolean(event.parentToolCallId || event.toolName === "codemode" || event.toolName === "bash"),
          rawArgsRange: parseRawRange(event.piNRawRange),
          argsOmitted: Boolean(event.piNBodyOmitted),
        });
        continue;
      }

      if (event.type === "tool_execution_end") {
        settleToolCall(event.toolCallId, event.toolName || "tool", event.result, !!event.isError, event.durationMs, {
          parentToolCallId: event.parentToolCallId,
          fileEvidence: event,
          rawResultRange: parseRawRange(event.piNRawRange),
          resultOmitted: Boolean(event.piNBodyOmitted),
          truncated: Boolean(event.piNTruncated),
          subcommandWarning: Boolean(event.piNSubcommandWarning),
        });
        continue;
      }

      // Message end
      if (event.type === "message_end") {
        const message = event.message;
        finishThinkingTags(state, appendAssistantPart, message?.role === "assistant" ? message.content : undefined);
        currentItems = closeThinkingItems(currentItems, state.assistantStartIndex);

        const rawRange = parseRawRange(event.piNRawRange);
        // A toolResult can be the only surviving terminal record. Prefer an
        // actual execution_end when present; its result may carry more detail.
        if (message?.role === "toolResult") {
          const id = message.toolCallId;
          // A history tail can begin at a standalone image or Code Mode
          // diagnostic. Its matching call may arrive on an earlier page.
          const orphanResult = typeof id === "string" && id &&
            (toolReadImage(message.toolName, message.content) ||
              (message.toolName === "codemode" && (message.details?.backgroundStatus ||
                message.details?.piNCalls?.issues?.length || message.details?.piNCalls?.models?.length || message.details?.calls?.length)))
            && findToolCallIndex(currentItems, id) < 0 && (!tailItems || findToolCallIndex(tailItems, id) < 0);
          if (message.piNResultBody || pendingTools.has(id) || orphanResult) {
            pushSessionMessage(message, undefined, undefined, rawRange);
          } else if (message.nestedCalls) {
            // A cold tail may only include the parent's final call record.
            const index = findToolCallIndex(currentItems, id);
            if (index < 0) pushSessionMessage(message, undefined, undefined, rawRange);
            else {
              const codeModeChildren = recordedNestedTools(message);
              if (codeModeChildren) currentItems[index] = { ...currentItems[index], codeModeChildren };
            }
          }
        }
        // Interrupt-and-send aborts the previous reply in this same stream.
        if (message?.role === "assistant" && message.stopReason === "error" && message.errorMessage) {
          currentItems.push({
            id: rowId("system"),
            type: "system", role: "assistant", content: message.errorMessage, isError: true,
            status: "error", timestamp: Date.now(),
          });
        }
        if (message?.role === "assistant" && Array.isArray(message.content)) {
          const ids = finalToolCallIds(message);
          if (state.leadingToolIds === undefined) state.leadingToolIds = ids;
          currentItems = pruneToolPlaceholders(currentItems, state.assistantStartIndex, ids, pendingTools, message.content);
          currentItems = finalizeThinkingItems(currentItems, message.content, state.assistantStartIndex, {
            rawRange,
            source: state.source,
            makeId: contentIndex => `think_${state.source}_${rawRange ? rawRange[0] : lineOffset}_${contentIndex}`,
          });
          const fullText = message.content.filter((c: { type: string }) => c.type === "text")
            .map((c: { text?: string }) => c.text || "").join("");
          // A cold tail can show only the runtime fallback when a large
          // agent_end separates it from this message. Prepending must retire
          // that tagged copy in the retained tail, without reparsing it or
          // deduplicating actual assistant messages with identical text.
          const { text } = backfillAssistantText(currentItems, state.assistantStartIndex, fullText, rowId);
          retireFinalResponseCopy(text);
          markFirstText(currentItems, state.assistantStartIndex, event.piNTiming);
          markAssistantReply(currentItems, state.assistantStartIndex, message, text, {
            executionId: options.executionId, receivedAt: event.piNReceivedAt ?? event.timestamp,
          });
          message.content.forEach((part: any, contentIndex: number) => {
            if (part?.type === "toolCall") {
              addToolCall(part.id, part.name || "tool", part.arguments || {}, "running", !!part.argsTruncated, contentIndex, "pending", {
                rawArgsRange: rawRange,
                argsOmitted: Boolean(part.piNBodyOmitted),
              });
            }
          });
        }
        if (message?.role === "assistant") {
          if (message.stopReason === "aborted" || message.stopReason === "error") settleTurn();
          appendNotices(collectAssistantMessageNotices(noticeTracker, message), message.timestamp ?? event.timestamp);
          state.assistantStartIndex = currentItems.length;
        }
        continue;
      }

      if (event.type === "usage" || (event.type === "entry_appended" && event.entry?.type === "usage")) {
        const entry = event.type === "entry_appended" ? event.entry : event;
        const notice = collectCacheWarmNotice(noticeTracker, entry);
        if (notice) appendNotices([notice], entry.timestamp ?? event.timestamp);
        continue;
      }

      if (event.type === "branch_summary") {
        resetNoticeCacheTracking(noticeTracker);
        continue;
      }

      // Auto- and manual-compaction: show "Compacting…" while in flight, and
      // emit a collapsible Compacted card once Pi finishes with a result.
      if (event.type === "compaction_start") {
        state.compacting = true;
        continue;
      }
      if (event.type === "compaction_end" || event.type === "compaction") {
        state.compacting = false;
        const compaction = extractCompactionInfo(event);
        if (compaction) {
          resetNoticeCacheTracking(noticeTracker);
          currentItems = closeThinkingItems(currentItems);
          const previous = currentItems[currentItems.length - 1];
          const isDuplicate = previous?.type === "compaction" &&
            previous.compaction?.summary === compaction.summary &&
            previous.compaction?.tokensBefore === compaction.tokensBefore &&
            previous.compaction?.firstKeptEntryId === compaction.firstKeptEntryId;
          if (!isDuplicate) {
            const parsedTs = typeof event.timestamp === "number"
              ? event.timestamp
              : typeof event.timestamp === "string"
                ? (Date.parse(event.timestamp) || Date.now())
                : Date.now();
            currentItems.push(createCompactionTranscriptItem(rowId("compact"), compaction, parsedTs));
          }
        }
        continue;
      }

      // Session start or system info - kept in workspace details, not in chat transcript
      if (event.type === "session") {
        continue;
      }

      // A restarted process cannot finish the previous process's background
      // jobs, even if a crash kept its exit marker out of the log.
      if (event.type === "pi_n_process_started" || event.type === "pi_n_process_exited") {
        state.compacting = false;
        settleTurn("execution");
        continue;
      }
      if (event.type === "agent_end" || event.type === "agent_settled") {
        settleTurn();
        continue;
      }
    } catch {
      if (parsedJson) continue;
      if (state.inFinalResponse) {
        appendFinalResponseLine(rawLine);
        continue;
      }
      const cleanLine = line.replace(/\u001b\[[0-9;]*m/g, "").trim();
      if (cleanLine === "── Final response ──") {
        resetThinkingTags();
        const lastUserIndex = currentItems.map(item => item.role).lastIndexOf("user");
        const currentTurnItems = lastUserIndex >= 0 ? currentItems.slice(lastUserIndex + 1) : currentItems;
        const hasStreamedAssistant = currentTurnItems.some(
          item => item.type === "text" && item.role === "assistant" && !item.rawOutput && !item.finalResponseCopy && Boolean(item.content?.trim())
        );
        state.finalResponseSuppressed = hasStreamedAssistant;
        state.inFinalResponse = true;
        continue;
      }

      // Even at a nonzero offset an intact delimiter above is unambiguous.
      if (leadingFragment) continue;
      // Plain text line (e.g. stderr or stdout raw logs)
      if (line.startsWith("[stderr]")) {
        if (
          line.includes("No project session found with id") &&
          line.includes("creating a new session with that id")
        ) {
          continue;
        }
        currentItems.push({
          id: rowId("err"),
          type: "system",
          content: line,
          isError: true,
          timestamp: Date.now(),
        });
      } else if (line.length > 2048 && /^\{"[A-Za-z0-9_-]{1,64}"\s*:/.test(line)) {
        // Never render truncated multi-kilobyte JSONL event fragments (e.g. an
        // oversized agent_end/toolResult record split at a chunk boundary) as
        // raw assistant markdown prose.
        continue;
      } else {
        const lastItem = currentItems[currentItems.length - 1];
        if (lastItem && lastItem.type === "text" && lastItem.role === "assistant" && lastItem.rawOutput) {
          lastItem.content = (lastItem.content || "") + "\n" + line;
        } else {
          currentItems.push({
            id: rowId("text"),
            type: "text",
            role: "assistant",
            content: line,
            rawOutput: true,
            timestamp: Date.now(),
          });
        }
      }
    }
  }

  return { currentItems, endByteOffset: state.byteOffset, endSource: state.source };
}

/** Parse only the older lines. The retained cursor still points at the live
 * end of the window, even when a start relocates an existing result. */
export function parsePrependedTranscriptChunk(
  lines: string[],
  startOffset: number,
  previousItems: TranscriptItem[],
  pendingTools: Map<string, TranscriptItem>,
  tailState: Pick<ParseTranscriptChunkState, "source" | "assistantStartIndex" | "settleBoundary" | "leadingToolIds">,
  options: TranscriptParseOptions,
): TranscriptItem[] {
  const tail = previousItems.slice();
  const frontState: ParseTranscriptChunkState = {
    source: tailState.source, byteOffset: startOffset, leadingFragment: startOffset > 0,
    inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
    seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  };
  const parsed = parseTranscriptChunkLines(lines, [], pendingTools, frontState, options, tail);
  // If the page split a Planner start/end pair, the start owns the raw
  // cursor. Reconcile only the leading end, never another equal-text turn.
  if (frontState.pendingUserStart) {
    const first = tail.findIndex(row => row.role === "user");
    if (tail[first]?.plannerUserEnd && tail[first].source === frontState.source) tail.splice(first, 1);
  }
  const continuesReply = tailState.leadingToolIds === undefined;
  const front = closeThinkingItems(pruneToolPlaceholders(parsed.currentItems, frontState.assistantStartIndex,
    tailState.leadingToolIds ?? null, pendingTools));
  if (frontState.leadingToolIds !== undefined) tailState.leadingToolIds = frontState.leadingToolIds;
  // A retained turn or process boundary applies to earlier calls, never to
  // the later tools that started after that boundary in the retained page.
  const boundary = tailState.settleBoundary;
  const settled = boundary ? settleInterruptedItems(front, boundary) : front;
  if (settled !== front) settled.forEach((item, index) => {
    if (item !== front[index] && item.toolCallId) pendingTools.delete(item.toolCallId);
  });
  const merged = [...settled, ...tail];
  // The original tail could not distinguish a background child from a
  // foreground call until its parent arrived. Never reopen a terminal result
  // or carry a job across a process restart.
  if (boundary === "turn" && merged.some(isActiveCodeModeScript)) {
    for (const [index, owner] of codeModeOwners(merged)) {
      const item = merged[index];
      if (item.status !== "interrupted" || item.result !== undefined || !isActiveCodeModeScript(merged[owner])) continue;
      merged[index] = { ...item, status: "running" };
      if (item.toolCallId) pendingTools.set(item.toolCallId, merged[index]);
    }
  }
  if (boundary !== "execution" && frontState.settleBoundary) tailState.settleBoundary = frontState.settleBoundary;
  // With no boundary in the retained tail, a later message_end must also
  // reconcile the just-prepended part of this same streaming reply.
  tailState.assistantStartIndex = continuesReply ? frontState.assistantStartIndex
    : Math.max(0, tailState.assistantStartIndex + merged.length - previousItems.length);
  return merged;
}
