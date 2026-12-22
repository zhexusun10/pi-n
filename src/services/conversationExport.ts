import type { GraphEvent, Snapshot } from "../types";
import { t } from "../i18n";
import { utf8Bytes } from "../lib/BoundedLruCache";
import { plannerBranch, plannerInputActive, plannerLogEnd, plannerReplayEdits, plannerTurnIds, type PlannerBranch } from "../lib/plannerHistory";
import type { ExecutionEventIndex } from "./executionIndex";
import { freshSegmentState, splitPlanningSegments } from "./planningSegments";
import { planningTranscript } from "./planningTranscript";
import type { TranscriptWindow } from "./transcriptWindow";
import { stripLeadingAttachmentPrefix } from "../utils/attachmentPath";
import { getTauriInvoke } from "./desktopPlatform";
import { indexConversationBranch, type ConversationBranch, type ConversationExecution } from "./conversationBranch";
import { ambientHookSummary } from "./ambientHookMessage";
import { deduceRouteType } from "./executionRoute";
import { triggerBrowserDownload } from "./imageActions";
import { historyApi } from "./backend/history";
import { transcriptApi } from "./backend/transcripts";
import { plannerDeliveryVisible } from "./plannerSteers";
import { legacyPlannerReceipts, plannerUserRows, type LegacyPlannerReceipts } from "./plannerText";
import { parseTranscriptChunkLines } from "./transcriptParser";

const PAGE = 512 * 1024;
type Page = { startOffset: number; nextOffset: number; totalBytes: number; content: string };

// Pin the first observed end so exporting a live log cannot chase the writer forever.
async function readLog(read: (offset: number, limit: number, end?: number) => Promise<Page>, end?: number): Promise<TranscriptWindow> {
  if (end === 0) return { start: 0, end, total: end, settled: true, text: "" };
  const chunks: string[] = [];
  let offset = 0;
  do {
    const page = await read(offset, Math.min(PAGE, end === undefined ? PAGE : end - offset), end);
    end ??= page.totalBytes;
    if (page.startOffset !== offset || !Number.isSafeInteger(end) || !Number.isSafeInteger(page.nextOffset) ||
        !Number.isSafeInteger(page.totalBytes) || page.totalBytes < end || page.nextOffset > page.totalBytes ||
        page.nextOffset - offset !== utf8Bytes(page.content) || (page.nextOffset === offset && offset !== end)) {
      throw new Error(t("执行轨迹不完整，请重试。"));
    }
    // Forward reads have a minimum of four bytes. The last read can cross
    // an edited UTF-8 boundary by up to three bytes.
    if (page.nextOffset > end) {
      const bytes = new TextEncoder().encode(page.content);
      chunks.push(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end - offset)));
    } else chunks.push(page.content);
    offset = page.nextOffset;
  } while (offset < end);
  return { start: 0, end, total: end, settled: true, text: chunks.join("") };
}

type Position = Pick<GraphEvent, "timestamp" | "sequence">;
type Submission = { submission: GraphEvent; receipt?: GraphEvent };
type Source = { id: string; start: Position; inputs: Submission[]; endOffset?: number };
type Planner = Source & { kind: "planner"; goal?: string; replay?: { text: string; clipped: boolean } };
type Worker = Source & { kind: "execution"; fallback?: string; inherited: boolean };
type Message = { at: Position; user: boolean; text: string };

function compare(a: Position, b: Position) {
  return a.sequence - b.sequence || a.timestamp - b.timestamp;
}

function user(messages: Message[], at: Position, body?: string) {
  const text = stripLeadingAttachmentPrefix(body ?? "");
  if (text) messages.push({ at, user: true, text: ambientHookSummary(text) });
}

function plannerInputs(snapshot: Snapshot, history: PlannerBranch, plans: Map<string, Planner>,
  deliveries: ExecutionEventIndex["planner"], transferred: boolean, messages: Message[]) {
  for (const { id, start, goal, endOffset } of plans.values()) {
    // Direct owns the header before a transfer. Even an identical first
    // Planner goal is then a new prompt, not a copy of the header.
    const attempt = history.attempts.get(id);
    if (!goal || endOffset === 0 || attempt?.review || attempt?.replacementIndex !== undefined ||
        (!transferred && attempt?.opening && goal === snapshot.originalGoal)) continue;
    user(messages, start, goal);
  }
  for (const delivery of deliveries.values()) {
    const { submission } = delivery;
    const id = submission.planning_id;
    if (!id || !plannerDeliveryVisible(history, delivery)) continue;
    if (history.removedPlanningIds.has(id)) user(messages, submission, submission.instruction);
    else plans.get(id)?.inputs.push(delivery);
  }
  for (const e of snapshot.events) {
    if (!plannerInputActive(history, e)) continue;
    if (e.type === "planner_conversation_edited" && !e.first_turn) user(messages, e, e.instruction);
    if (e.type === "planner_steer_submitted" && e.planning_id && !e.request_id && !e.receipt_in_metadata) {
      plans.get(e.planning_id)?.inputs.push({ submission: e });
    }
  }
}

function executionInputs(snapshot: Snapshot, branch: ConversationBranch, workers: Map<string, Worker>, messages: Message[]) {
  const { index } = branch;
  const serial = deduceRouteType(snapshot) === "serial";
  for (const e of index.visibleEvents) {
    if (e.type === "started" || e.type === "merger_started") {
      const source = e.execution && workers.get(e.execution.id);
      if (source) source.start = e;
      continue;
    }
    const kind = branch.input(e, serial);
    if (!kind) continue;
    const owner = index.executionId(snapshot.nodes, e);
    const source = owner ? workers.get(owner) : undefined;
    if (source?.inherited) continue;
    const continuation = kind === "merger" && owner && !e.request_id && index.steers.get(owner)?.[0] === e;
    if (e.type === "steered" && !continuation) {
      const receipt = index.receiptFor(e);
      if (receipt?.status === "failed" || receipt?.status === "withdrawn") continue;
      if (source) source.inputs.push({ submission: e, receipt });
      // Pre-cursor edits retain earlier event-only inputs, not readable bytes.
      else user(messages, e, e.instruction);
    } else {
      // One dispatch can merge several passive prompts into an internal row.
      user(messages, e, e.instruction);
      if (source && compare(e, source.start) > 0) source.start = e;
    }
  }
}

/** Events own user text and cross-log positions. Pi owns the order of
 * displayed turns within each log. Give a prompt and its replies one
 * nondecreasing position, so an overtaken Follow-up cannot sort back ahead. */
function appendLog(messages: Message[], source: Planner | Worker, content: string, receipts?: LegacyPlannerReceipts) {
  const tagged = new Map<string, Submission>();
  // Anonymous records have no stronger evidence than an occurrence in this
  // source. A tagged request never enters this queue, even on a failed join.
  const legacy = new Map<string, Submission[]>();
  for (const input of source.inputs) {
    const request = input.submission.request_id;
    if (request) tagged.set(request, input);
    else {
      const text = input.submission.instruction?.trim() ?? "";
      const queue = legacy.get(text) ?? [];
      queue.push(input);
      legacy.set(text, queue);
    }
  }
  for (const queue of legacy.values()) queue.reverse();
  const state = freshSegmentState({ source: source.id, text: content, startOffset: 0 });
  const lines = content.split("\n");
  const { currentItems } = parseTranscriptChunkLines(lines, state.items, state.pendingTools, state, {
    showUserTurns: true, skipFirstUser: false,
    ...(source.kind === "execution" ? { executionId: source.id, userTurnRequestIds: [...tagged.keys()],
      skipLeadingUserTurn: !source.inherited, userTurnTexts: source.inherited ? undefined : [...legacy.keys()] }
      : { legacyPlannerSteers: receipts?.[source.id] }),
  });
  let opening = source.kind === "planner" && legacy.size > 0 && plannerUserRows(lines, receipts, source.id).next().value?.opening;
  let at = source.start;
  for (const row of currentItems) {
    if (row.type !== "text" || row.rawOutput || row.isError) continue;
    if (row.role === "assistant" && row.content?.trim()) {
      messages.push({ at, user: false, text: row.content });
    } else if (row.role === "user") {
      // Only immutable Direct imports store human follow-ups without events.
      if (source.kind === "execution" && source.inherited) { user(messages, at, row.content); continue; }
      if (source.kind === "planner" && row.source !== source.id) continue;
      const request = source.kind === "execution" ? row.steerRequestId : row.plannerSteerId;
      if (opening) {
        opening = false;
        if (!request) continue;
      }
      const input = request ? tagged.get(request) : legacy.get(row.content ?? "")?.pop();
      if (!input) continue;
      if (request) tagged.delete(request);
      const point = input.receipt?.status === "consumed" ? input.receipt : input.submission;
      if (compare(at, point) < 0) at = point;
      user(messages, at, input.submission.instruction);
    }
  }
  // Unread submissions stay at their event position. A retained prefix
  // cannot inherit missing rows or an unread queue from the abandoned suffix.
  if (source.endOffset !== undefined || (source.kind === "planner" && source.replay?.clipped)) return;
  for (const { submission } of tagged.values()) user(messages, submission, submission.instruction);
  for (const queue of legacy.values()) {
    for (const { submission } of queue) user(messages, submission, submission.instruction);
  }
}

function readPlanner(plan: Planner) {
  return readLog((offset, limit) =>
    transcriptApi.getPlanningOutput(plan.id, { kind: "forward", offset, limit }), plan.endOffset);
}

async function plannerExport(snapshot: Snapshot, deliveries?: ExecutionEventIndex["planner"]) {
  const branch = plannerBranch(snapshot);
  let history = deliveries && branch;
  const receipts = deliveries && legacyPlannerReceipts(deliveries);
  const ids = new Set(plannerTurnIds(snapshot.events, branch));
  const latest = snapshot.planningId || snapshot.planning?.planningId;
  if (latest) ids.add(latest);
  if (!history) for (const attempt of branch.attempts.values()) if (attempt.hasLog) ids.add(attempt.id);
  const plans = new Map<string, Planner>();
  const serial = deduceRouteType(snapshot) === "serial";
  for (const id of ids) {
    if (history?.removedPlanningIds.has(id)) continue;
    const attempt = branch.attempts.get(id);
    const summary = snapshot.planning?.planningId === id ? snapshot.planning : undefined;
    // The serial router also issues planning IDs, without creating a Planner transcript.
    if (serial && !attempt?.hasLog && !summary?.roles?.planner) continue;
    const start = { timestamp: attempt?.createdAt ?? summary?.createdAt ?? attempt?.timestamp ?? 0, sequence: attempt?.sequence ?? 0 };
    plans.set(id, { kind: "planner", id, start, goal: attempt?.goal ?? summary?.goal, inputs: [], endOffset: plannerLogEnd(history, id) });
  }
  // Only pre-cut edits need neighbouring raw logs. Replay through the same
  // branch projection as the transcript, before authorizing any fallbacks.
  if (history && plannerReplayEdits(history).length) {
    const windows = new Map<string, TranscriptWindow>();
    for (const plan of plans.values()) windows.set(plan.id, await readPlanner(plan));
    const transcript = planningTranscript(snapshot.runId, [...plans.keys()], { branch: history, deliveries, receipts });
    const active = splitPlanningSegments(transcript.compose(windows));
    const selected = new Map(active?.map(({ source, text }) => [source, text]));
    const removedInputSequences = new Set(history.removedInputSequences);
    for (const [id, plan] of plans) {
      const text = selected.get(id);
      if (text !== undefined) {
        // A rewritten legacy steer can be absent from the selected log but
        // still present in the event projection. Don't re-emit it as unread.
        plan.replay = { text, clipped: utf8Bytes(text) < windows.get(id)!.end };
        continue;
      }
      plans.delete(id);
      const sequence = history.replacements.get(id)?.sequence;
      if (sequence !== undefined) removedInputSequences.add(sequence);
    }
    // Window recovery can hide a prompt, but never changes the Run's cut.
    history = { ...history, removedInputSequences };
  }
  return { history, receipts, plans };
}

async function renderConversation(id: string, trace: boolean) {
  const snapshot = await historyApi.exportHistory(id, trace ? "trace" : "markdown");
  if (snapshot.runId !== id) throw new Error(t("执行记录与请求不匹配"));
  const branch = snapshot.events.find(event => event.type === "conversation_branched");
  const conversation = trace ? undefined : indexConversationBranch(snapshot);
  const { history, receipts, plans } = await plannerExport(snapshot, conversation?.index.planner);
  const attempts: ConversationExecution[] = [...(conversation?.executions ?? snapshot.executions)];
  attempts.push(...(conversation?.mergers.values() ?? snapshot.mergers ?? []));
  const workers = new Map<string, Worker>();
  for (const exec of attempts) workers.set(exec.id, {
    kind: "execution", id: exec.id, inherited: exec.id === branch?.execution_id,
    start: { timestamp: exec.startedAt, sequence: 0 }, inputs: [], endOffset: exec.historyEndOffset,
    fallback: exec.output,
  });
  const sources: (Planner | Worker)[] = [...plans.values(), ...workers.values()];
  const transferred = branch?.planner_history_bytes !== undefined;
  if (transferred && branch.execution_id && (!history || plannerInputActive(history, branch))) sources.unshift({
    kind: "execution", id: branch.execution_id, inherited: true, start: branch, inputs: [],
    endOffset: trace ? undefined : branch.planner_history_bytes,
  });

  const messages: Message[] = [];
  if (history && conversation) {
    user(messages, { timestamp: 0, sequence: 0 }, snapshot.originalGoal);
    plannerInputs(snapshot, history, plans, conversation.index.planner, transferred, messages);
    executionInputs(snapshot, conversation, workers, messages);
  }
  const logs: { kind: string; id: string; content: string }[] = [];
  for (const source of sources) {
    const { text } = source.kind === "planner" ? source.replay ?? await readPlanner(source) :
      await readLog((offset, limit, endOffset) => transcriptApi.getExecutionOutput(id, source.id,
        { kind: "forward", offset, limit, endOffset }), source.endOffset);
    // Never fall back from a retained prefix to the abandoned full output.
    const content = source.kind === "execution" && source.endOffset === undefined ? text || source.fallback || "" : text;
    if (trace) logs.push({ kind: source.kind, id: source.id, content });
    else appendLog(messages, source, content, receipts);
  }
  if (trace) return JSON.stringify({ version: 1, conversations: [{ snapshot, logs }] });
  // Keep the title literal in its heading, but preserve Markdown in message bodies.
  const title = (snapshot.title?.trim() || id).replace(/\s+/g, " ").replace(/[\\`*_\[\]<>#!&~|]/g, "\\$&");
  return [`# ${title}`, ...messages.sort((a, b) => compare(a.at, b.at))
    .map(({ user, text }) => `## ${user ? t("用户") : t("助手")}\n\n${text}`)].join("\n\n");
}

export type ExportFormat = "markdown" | "trace" | "pi-session";
const fileTypes = {
  markdown: ["md", "text/markdown;charset=utf-8"], trace: ["json", "application/json"],
  "pi-session": ["jsonl", "application/x-ndjson"],
} as const;

export async function exportConversation(id: string, format: ExportFormat) {
  let content: string;
  if (format === "pi-session") {
    const session = await historyApi.exportPiSession(id);
    if (!session) throw new Error(t("此对话没有已保存的主 Pi session。"));
    if (session.runId !== id || typeof session.content !== "string" || !session.content) throw new Error(t("执行记录与请求不匹配"));
    content = session.content;
  } else content = await renderConversation(id, format === "trace") + "\n";
  const invoke = getTauriInvoke();
  if (invoke) return invoke<string>("save_conversation_export", { content, format });
  const [ext, type] = fileTypes[format];
  const blob = new Blob([content], { type });
  const safeId = id.replace(/[^a-z0-9_-]/gi, "_").slice(0, 80);
  triggerBrowserDownload(blob, `pi-n-conversation-${safeId}.${ext}`);
}
