import { TRANSCRIPT } from "../../engine/contracts/execution.generated";
import type { ToolCallEvent, TranscriptItem } from "../types";
import { plannerContentText } from "./plannerText";
import { closeThinkingItems, finalizeThinkingItems, updateThinkingItems } from "./thinkingTranscript";
import { createCompactionTranscriptItem, extractCompactionInfo } from "./compactionEvent";
import {
  appendOrMergeNoticeItem,
  collectAssistantMessageNotices,
  collectCacheWarmNotice,
  parseTimestampMs,
  resetNoticeCacheTracking,
  type NoticeTrackerState,
} from "./transcriptNotices";
import { settleInterruptedItems } from "./transcriptSettle";
import { finalToolCallIds, pruneToolPlaceholders, upsertToolCall } from "./toolCallUpdates";
import { toolOutcome, type ToolEnd } from "./toolOutcome";
import { appendItemDelta, backfillAssistantText, markAssistantReply, markFirstText } from "./transcriptUpdates";
import { extensionErrorText } from "./extensionErrors";

const RecordType = TRANSCRIPT.records;
const DeltaType = TRANSCRIPT.delta.types;

export interface PlannerStreamState {
  runId: string;
  stage: "idle" | "planning" | "completed" | "stopped" | "error";
  items: TranscriptItem[];
  plannerMessageStart: number;
  /** Admission for this stream only. History and continuations are not queue owners. */
  planningId?: string;
  representedPlanningIds: string[];
  recoveringPlanningId?: string;
  isContinuation: boolean;
  startedAt: number | undefined;
  plannerThinking: string;
  plannerThinkingActive: boolean;
  plannerText: string;
  tools: TranscriptItem[];
  // Live Planner auto-compaction: no transcript rows, only the working label.
  compacting: boolean;
  noticeTracker?: NoticeTrackerState;
}

export const initialPlannerStream: PlannerStreamState = {
  runId: "",
  stage: "idle",
  items: [],
  plannerMessageStart: 0,
  representedPlanningIds: [],
  isContinuation: false,
  startedAt: undefined,
  plannerThinking: "",
  plannerThinkingActive: false,
  plannerText: "",
  tools: [],
  compacting: false,
  noticeTracker: {},
};

function appendErrorItem(items: TranscriptItem[], errorMsg: string): TranscriptItem[] {
  const closed = closeThinkingItems(items);
  if (closed.some(i => (i.isError || i.status === "error") && i.content === errorMsg)) {
    return closed;
  }
  return [
    ...closed,
    {
      id: `planner_error_${Date.now()}`,
      type: "text",
      role: "assistant",
      content: errorMsg,
      isError: true,
      status: "error",
      timestamp: Date.now(),
    },
  ];
}

export function settlePlannerTurn(prev: PlannerStreamState, boundary: "turn" | "execution" = "turn"): PlannerStreamState {
  const items = settleInterruptedItems(prev.items, boundary);
  if (items === prev.items && !prev.plannerThinkingActive && prev.plannerMessageStart === items.length) return prev;
  return { ...prev, items, tools: items.filter(item => item.type === "tool_call"),
    plannerThinkingActive: false, plannerMessageStart: items.length };
}

export function stopPlannerStream(prev: PlannerStreamState): PlannerStreamState {
  return { ...settlePlannerTurn(prev, "execution"), stage: "stopped", startedAt: undefined, compacting: false };
}

export function appendPlannerError(
  prev: PlannerStreamState,
  errorMsg: string,
  markErrorStage = false,
): PlannerStreamState {
  const nextItems = appendErrorItem(prev.items, errorMsg);
  if (!markErrorStage && nextItems === prev.items) return prev;
  return {
    ...prev,
    ...(markErrorStage ? { startedAt: undefined, stage: "error" as const } : {}),
    items: nextItems,
  };
}

export function applyPlannerCompaction(
  prev: PlannerStreamState,
  event: any,
): PlannerStreamState {
  if (event?.type === RecordType.Compacting) {
    return prev.compacting ? prev : { ...prev, compacting: true };
  }
  if (event?.type === RecordType.Compacted || event?.type === RecordType.Compaction) {
    const compaction = extractCompactionInfo(event);
    if (!compaction) {
      return prev.compacting ? { ...prev, compacting: false } : prev;
    }
    const closed = closeThinkingItems(prev.items);
    const previous = closed[closed.length - 1];
    const isDuplicate = previous?.type === "compaction" &&
      previous.compaction?.summary === compaction.summary &&
      previous.compaction?.tokensBefore === compaction.tokensBefore &&
      previous.compaction?.firstKeptEntryId === compaction.firstKeptEntryId;
    if (isDuplicate) {
      return prev.compacting ? { ...prev, compacting: false } : prev;
    }
    const now = Date.now();
    const noticeTracker: NoticeTrackerState = { ...prev.noticeTracker };
    resetNoticeCacheTracking(noticeTracker);
    return {
      ...prev,
      compacting: false,
      noticeTracker,
      items: [
        ...closed,
        createCompactionTranscriptItem(`planner_compact_${now}_${closed.length}`, compaction, now, true),
      ],
    };
  }
  return prev;
}

export function applyPlannerEntryAppended(
  prev: PlannerStreamState,
  event: any,
): PlannerStreamState {
  const entry = event?.type === RecordType.Entry ? event.entry : event;
  if (!entry || entry.type !== "usage" || entry.kind !== "cache_warm") return prev;
  const noticeTracker: NoticeTrackerState = { ...prev.noticeTracker };
  const notice = collectCacheWarmNotice(noticeTracker, entry);
  if (!notice) return prev;
  const now = Date.now();
  const items = appendOrMergeNoticeItem(
    prev.items,
    `planner_notice_${now}_${prev.items.length}`,
    notice,
    now,
    true,
  );
  return { ...prev, noticeTracker, items };
}

export function applyPlannerExtensionError(
  prev: PlannerStreamState,
  event: Parameters<typeof extensionErrorText>[0],
): PlannerStreamState {
  // A failed extension hook is a visible diagnostic, not proof that Pi's
  // underlying turn failed or stopped. Keep the current planning stage.
  return appendPlannerError(prev, extensionErrorText(event));
}

export function applyPlannerUserMessageStart(
  prev: PlannerStreamState,
  content: unknown,
  steerId: string | undefined,
  timestamp?: unknown,
): PlannerStreamState {
  if (steerId && prev.items.some(item => item.plannerSteerId === steerId)) return prev;
  prev = settlePlannerTurn(prev);
  if (!steerId) return prev;
  const images = Array.isArray(content) ? content.filter((part: any) => part?.type === "image") : [];
  return {
    ...prev,
    items: [
      ...prev.items,
      {
        id: `msg-${steerId}`,
        plannerSteerId: steerId,
        type: "text",
        role: "user",
        content: plannerContentText(content).trim(),
        images: images.length ? images : undefined,
        timestamp: parseTimestampMs(timestamp),
        animateAppear: true,
      },
    ],
  };
}

export function applyPlannerToolCallUpdate(
  prev: PlannerStreamState,
  event: ToolCallEvent,
): PlannerStreamState {
  const start = event.type === DeltaType.CallStart;
  const call = start ? event : event.toolCall;
  if (!call) return prev;
  const items = upsertToolCall(closeThinkingItems(prev.items, prev.plannerMessageStart), {
    toolCallId: call.id,
    toolName: start ? event.toolName : event.toolCall.name,
    args: start ? undefined : event.toolCall.arguments,
    argsTruncated: !start && event.toolCall.argsTruncated,
    contentIndex: event.contentIndex,
    phase: start ? "generating" : "pending",
  }, prev.plannerMessageStart);
  return { ...prev, items, plannerThinkingActive: false, tools: items.filter(item => item.type === "tool_call") };
}

export function applyPlannerThinkingUpdate(
  prev: PlannerStreamState,
  aEvent: any,
): PlannerStreamState {
  const items = updateThinkingItems(prev.items, aEvent, prev.plannerMessageStart);
  return {
    ...prev,
    items,
    plannerThinking: items.filter(item => item.type === "thinking" && item.content).map(item => item.content).join("\n\n"),
    plannerThinkingActive: items.some(item => item.type === "thinking" && item.status === "running"),
  };
}

export function applyPlannerTextDelta(
  prev: PlannerStreamState,
  thinkChunk: string,
  textChunk: string,
  thinkingActive: boolean,
  timing?: TranscriptItem['piNTiming'],
): PlannerStreamState {
  let items = prev.items;
  if (thinkChunk) {
    items = appendItemDelta(items, "thinking", thinkChunk, thinkingActive, prev.plannerMessageStart);
  }
  if (!thinkingActive) items = closeThinkingItems(items, prev.plannerMessageStart);
  if (textChunk) {
    items = appendItemDelta(items, "text", textChunk, true, prev.plannerMessageStart);
    markFirstText(items, prev.plannerMessageStart, timing);
  }
  return {
    ...prev,
    items,
    plannerThinking: prev.plannerThinking + thinkChunk,
    plannerThinkingActive: thinkingActive,
    plannerText: prev.plannerText + textChunk,
  };
}

export function applyPlannerAssistantMessageEnd(
  prev: PlannerStreamState,
  message: any,
  receivedAt?: number | string,
  timing?: TranscriptItem['piNTiming'],
): PlannerStreamState {
  const failureStopReason = message?.stopReason;
  const failureMessage = message?.errorMessage;
  const content = Array.isArray(message?.content) ? message.content : [];
  const retained = pruneToolPlaceholders(prev.items, prev.plannerMessageStart, finalToolCallIds(message), undefined, content);
  let items = finalizeThinkingItems(retained, content, prev.plannerMessageStart);
  const replyText = content.filter((part: any) => part?.type === "text").map((part: any) => part.text ?? "").join("");
  const { text, added } = backfillAssistantText(items, prev.plannerMessageStart, replyText);
  markFirstText(items, prev.plannerMessageStart, timing);
  markAssistantReply(items, prev.plannerMessageStart, message, text, { receivedAt });
  content.forEach((part: any, contentIndex: number) => {
    if (part?.type === "toolCall") {
      items = upsertToolCall(items, {
        toolCallId: part.id,
        toolName: part.name,
        args: part.arguments,
        argsTruncated: !!part.argsTruncated,
        contentIndex,
        phase: "pending",
      }, prev.plannerMessageStart);
    }
  });
  if (failureStopReason === "error" || failureStopReason === "aborted") {
    items = settleInterruptedItems(items, "turn");
    if (failureStopReason === "error" && failureMessage) items = appendErrorItem(items, failureMessage);
  }
  const noticeTracker: NoticeTrackerState = { ...prev.noticeTracker };
  const notices = collectAssistantMessageNotices(noticeTracker, message);
  if (notices.length > 0) {
    const now = Date.now();
    for (const notice of notices) {
      items = appendOrMergeNoticeItem(items, `planner_notice_${now}_${items.length}`, notice, now, true);
    }
  }
  return {
    ...prev,
    items,
    noticeTracker,
    tools: items.filter(item => item.type === "tool_call"),
    plannerMessageStart: items.length,
    plannerText: prev.plannerText + added,
    plannerThinking: items.filter(item => item.type === "thinking" && item.content).map(item => item.content).join("\n\n"),
    plannerThinkingActive: false,
  };
}

export function applyPlannerToolExecutionStart(
  prev: PlannerStreamState,
  pEvent: any,
): PlannerStreamState {
  const nested = Boolean(pEvent.parentToolCallId);
  const items = upsertToolCall(nested ? prev.items : closeThinkingItems(prev.items), {
    toolCallId: pEvent.toolCallId,
    parentToolCallId: pEvent.parentToolCallId,
    toolName: pEvent.toolName,
    args: pEvent.args,
    argsTruncated: !!pEvent.argsTruncated,
    phase: "executing",
    delivery: pEvent.type === RecordType.JobDetached ? "background" : undefined,
  }, prev.plannerMessageStart);
  return {
    ...prev,
    items,
    plannerThinkingActive: nested && prev.plannerThinkingActive,
    tools: items.filter(item => item.type === "tool_call"),
  };
}

export function applyPlannerToolExecutionEnd(
  prev: PlannerStreamState,
  pEvent: ToolEnd,
  args: Record<string, unknown> = {},
  outcome?: ReturnType<typeof toolOutcome>,
): PlannerStreamState {
  let nextItems = prev.items.slice();
  let index = pEvent.toolCallId
    ? nextItems.findIndex(item => item.type === "tool_call" && item.toolCallId === pEvent.toolCallId)
    : -1;
  if (index < 0) {
    nextItems = upsertToolCall(nextItems, {
      toolCallId: pEvent.toolCallId,
      toolName: pEvent.toolName,
      args,
      phase: "executing",
    }, prev.plannerMessageStart);
    index = nextItems.length - 1;
  }
  const item = nextItems[index];
  nextItems[index] = (outcome ?? toolOutcome(pEvent, item.toolName)).apply(item);
  return { ...prev, items: nextItems, tools: nextItems.filter(item => item.type === "tool_call") };
}
