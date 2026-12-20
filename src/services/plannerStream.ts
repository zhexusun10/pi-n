import type { Snapshot, TranscriptItem } from "../types";
import type { PlannerEdgeEdit, PlannerNodeEdit } from "../lib/plannerGraphEdits";
import { plannerContentText, stripPlannerContext } from "./plannerText";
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
import { codeModeSummary, finalToolCallIds, pruneToolPlaceholders, upsertToolCall, toolNameUpdate } from "./toolCallUpdates";
import { settledFileActivity } from "./fileChangeActivity";
import { backgroundToolFields, toolReadImage, toolResultStatus } from "./toolOutput";
import { appendItemDelta, backfillAssistantText, markAssistantReply, markFirstText } from "./transcriptUpdates";
import { extensionErrorText } from "./extensionErrors";

export interface PlannerStreamState {
  runId: string;
  stage: "idle" | "planning" | "completed" | "stopped" | "error";
  items: TranscriptItem[];
  plannerMessageStart: number;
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
  if (event?.type === "compaction_start") {
    return prev.compacting ? prev : { ...prev, compacting: true };
  }
  if (event?.type === "compaction_end" || event?.type === "compaction") {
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
  const entry = event?.type === "entry_appended" ? event.entry : event;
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
  if (steerId && prev.items.some(item => item.id === `msg-${steerId}`)) return prev;
  prev = settlePlannerTurn(prev);
  if (!steerId) return prev;
  const images = Array.isArray(content) ? content.filter((part: any) => part?.type === "image") : [];
  return {
    ...prev,
    items: [
      ...prev.items,
      {
        id: `msg-${steerId}`,
        type: "text",
        role: "user",
        content: stripPlannerContext(plannerContentText(content)).trim(),
        images: images.length ? images : undefined,
        timestamp: parseTimestampMs(timestamp),
        animateAppear: true,
      },
    ],
  };
}

export function applyPlannerToolCallUpdate(
  prev: PlannerStreamState,
  aEvent: any,
): PlannerStreamState {
  const part = aEvent.type === "toolcall_end" ? aEvent.toolCall : aEvent.partial?.content?.[aEvent.contentIndex];
  const toolCallId = aEvent.id || part?.id;
  const toolName = aEvent.toolName || part?.name;
  const args = aEvent.arguments || part?.arguments;
  const items = upsertToolCall(closeThinkingItems(prev.items, prev.plannerMessageStart), {
    toolCallId,
    toolName,
    args,
    argsTruncated: !!(aEvent.argsTruncated || part?.argsTruncated),
    contentIndex: aEvent.contentIndex,
    phase: aEvent.type === "toolcall_start" ? "generating" : "pending",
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
  const retained = pruneToolPlaceholders(prev.items, prev.plannerMessageStart, finalToolCallIds(message));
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
    phase: pEvent.type === "pi_n_bash_backgrounded" ? "backgrounded" : "executing",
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
  pEvent: any,
  resText: string,
  exitCode: number | null,
  isErr: boolean,
  truncated: boolean,
  args: Record<string, any>,
): PlannerStreamState {
  const updateTool = (t: TranscriptItem): TranscriptItem => {
    const toolName = toolNameUpdate(t.toolName, pEvent.toolName);
    const status = toolResultStatus(toolName, pEvent.result?.details, resText, isErr);
    const background = backgroundToolFields(toolName, status, pEvent.result?.details);
    if (status === "background" && t.result !== undefined) return { ...t, ...background };
    const codeModeCalls = codeModeSummary(toolName, pEvent.result?.details);
    return {
      ...t,
      toolName,
      ...(pEvent.parentToolCallId ? { parentToolCallId: pEvent.parentToolCallId } : {}),
      ...background,
      ...(codeModeCalls ? { codeModeCalls } : {}),
      ...settledFileActivity(t, toolName, pEvent, pEvent.result?.details?.piNCreatedFile, isErr),
      result: resText,
      readImage: isErr ? undefined : toolReadImage(toolName, pEvent.result?.content),
      exitCode,
      bashStatus: pEvent.result?.details?.bashStatus,
      truncated: status !== "background" && truncated,
      durationMs: status === "background" ? undefined : typeof pEvent.durationMs === "number" ? pEvent.durationMs : t.durationMs,
      isError: status === "error",
      status,
    };
  };

  let nextItems = prev.items.slice();
  let index = pEvent.toolCallId
    ? nextItems.findIndex(item => item.type === "tool_call" && item.toolCallId === pEvent.toolCallId)
    : -1;
  if (!pEvent.toolCallId) {
    for (let i = nextItems.length - 1; i >= 0; i--) {
      if (nextItems[i].type === "tool_call" && nextItems[i].toolName === pEvent.toolName && nextItems[i].status === "running") {
        index = i;
        break;
      }
    }
  }
  if (index < 0) {
    nextItems = upsertToolCall(nextItems, {
      toolCallId: pEvent.toolCallId,
      toolName: pEvent.toolName,
      args,
      phase: "executing",
    }, prev.plannerMessageStart);
    index = nextItems.length - 1;
  }
  nextItems[index] = updateTool(nextItems[index]);
  return { ...prev, items: nextItems, tools: nextItems.filter(item => item.type === "tool_call") };
}

export function applyPlannerNodeEditsToState(prev: Snapshot, edits: readonly PlannerNodeEdit[]): Snapshot {
  return applyPlannerGraphEditsToState(prev, edits, []);
}

function previewDependencyDagOutgoing(
  nodes: readonly Snapshot["graph"]["nodes"][number][],
  edges: readonly Snapshot["graph"]["edges"][number][],
): Map<string, string[]> | undefined {
  const ids = new Set(nodes.map(node => node.id));
  if (ids.size !== nodes.length) return undefined;
  const degrees = new Map<string, number>(nodes.map(node => [node.id, 0]));
  const outgoing = new Map<string, string[]>(nodes.map(node => [node.id, []]));
  const seenPairs = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) return undefined;
    let targets = seenPairs.get(edge.from);
    if (!targets) {
      targets = new Set();
      seenPairs.set(edge.from, targets);
    }
    if (targets.has(edge.to)) return undefined;
    targets.add(edge.to);
    if (edge.feedback) continue;
    degrees.set(edge.to, (degrees.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)!.push(edge.to);
  }
  const ready = Array.from(degrees.entries()).filter(([, degree]) => degree === 0).map(([id]) => id);
  let head = 0;
  while (head < ready.length) {
    const id = ready[head++];
    for (const next of outgoing.get(id) ?? []) {
      const remaining = degrees.get(next)! - 1;
      degrees.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  return head === ids.size ? outgoing : undefined;
}

function pruneRedundantPreviewEdges(
  nodes: readonly Snapshot["graph"]["nodes"][number][],
  edges: Snapshot["graph"]["edges"],
): Snapshot["graph"]["edges"] {
  const outgoing = previewDependencyDagOutgoing(nodes, edges);
  if (!outgoing) return edges;
  const redundantTargets = new Map<string, Set<string>>();
  for (const [source, neighbors] of outgoing) {
    if (neighbors.length <= 1) continue;
    const indirectlyReachable = new Set<string>();
    const expanded = new Set<string>();
    const queue = neighbors.slice();
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (expanded.has(current)) continue;
      expanded.add(current);
      for (const next of outgoing.get(current) ?? []) {
        if (!indirectlyReachable.has(next)) {
          indirectlyReachable.add(next);
          queue.push(next);
        }
      }
    }
    if (indirectlyReachable.size > 0) {
      redundantTargets.set(source, indirectlyReachable);
    }
  }
  if (redundantTargets.size === 0) return edges;
  return edges.filter(edge => edge.feedback || !redundantTargets.get(edge.from)?.has(edge.to));
}

export function applyPlannerEdgeEditsToState(prev: Snapshot, edits: readonly PlannerEdgeEdit[]): Snapshot {
  return applyPlannerGraphEditsToState(prev, [], edits);
}

/**
 * Apply one accepted edit_graph batch atomically in the exact order used by
 * planner.ts: explicit edge deletions, node edits with incident-edge cascades,
 * edge upserts, and acyclic redundant-edge pruning.
 */
export function applyPlannerGraphEditsToState(
  prev: Snapshot,
  nodeEdits: readonly PlannerNodeEdit[],
  edgeEdits: readonly PlannerEdgeEdit[],
): Snapshot {
  if (nodeEdits.length === 0 && edgeEdits.length === 0) return prev;
  let nextNodes = [...prev.graph.nodes];
  let nextEdges = [...prev.graph.edges];
  for (const edit of edgeEdits) {
    if (edit.delete) {
      nextEdges = nextEdges.filter(item => item.from !== edit.from || item.to !== edit.to);
    }
  }
  for (const edit of nodeEdits) {
    if (edit.delete) {
      nextNodes = nextNodes.filter(item => item.id !== edit.id);
      nextEdges = nextEdges.filter(e => e.from !== edit.id && e.to !== edit.id);
    } else {
      const index = nextNodes.findIndex(item => item.id === edit.id);
      const isolatedWorkspace = edit.isolatedWorkspace ?? nextNodes[index]?.isolatedWorkspace;
      nextNodes[index < 0 ? nextNodes.length : index] = {
        id: edit.id, task: edit.task, ...(isolatedWorkspace !== undefined && { isolatedWorkspace }),
      };
    }
  }
  for (const edit of edgeEdits) {
    if (!edit.delete) {
      const existing = nextEdges.find(item => item.from === edit.from && item.to === edit.to);
      if (existing?.feedback === edit.feedback) continue;
      if (existing) nextEdges = nextEdges.filter(item => item !== existing);
      nextEdges.push({
        from: edit.from,
        to: edit.to,
        feedback: edit.feedback,
      });
    }
  }
  if (edgeEdits.length > 0) {
    nextEdges = pruneRedundantPreviewEdges(nextNodes, nextEdges);
  }
  return {
    ...prev,
    graph: {
      ...prev.graph,
      nodes: nextNodes,
      edges: nextEdges,
    },
    plan: null,
  };
}
