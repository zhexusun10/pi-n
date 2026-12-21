import type { GraphEvent, PlanningSummary, Snapshot } from "../types";
import { t } from "../i18n";
import { utf8Bytes } from "../lib/BoundedLruCache";
import { plannerBranch, plannerLogEnd, plannerReplayEdits, plannerTurnIds, reviewPlanningIds, type PlannerBranch } from "../lib/plannerHistory";
import { plannerDeliveries, withdrawnSteerSequences } from "../lib/steerDelivery";
import { freshSegmentState, splitPlanningSegments } from "./planningSegments";
import { planningTranscript } from "./planningTranscript";
import type { TranscriptWindow } from "./transcriptWindow";
import { stripLeadingAttachmentPrefix } from "../utils/attachmentPath";
import { getTauriInvoke } from "./apiBase";
import { activeNodeEventFilter, nodeConversationExecutions, type ConversationExecution } from "./conversationBranch";
import { ambientHookSummary } from "./ambientHookMessage";
import { indexExecutionEvents } from "./executionIndex";
import { deduceRouteType } from "./executionRoute";
import { triggerBrowserDownload } from "./imageActions";
import { runtimeService } from "./runtime";
import { legacyPlannerReceipts, type LegacyPlannerSteers } from "./plannerText";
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
type Worker = Source & { kind: "execution"; node?: string; fallback?: string; inherited: boolean; retained?: ReadonlySet<number> };
type Message = { at: Position; user: boolean; text: string };

function compare(a: Position, b: Position) {
  return a.timestamp - b.timestamp || a.sequence - b.sequence;
}

function user(messages: Message[], at: Position, body?: string) {
  const text = stripLeadingAttachmentPrefix(body ?? "");
  if (text) messages.push({ at, user: true, text: ambientHookSummary(text) });
}

function plannerInputs(snapshot: Snapshot, history: PlannerBranch, plans: Map<string, Planner>, transferred: boolean, messages: Message[]) {
  const review = reviewPlanningIds(snapshot.events);
  const first = plans.keys().next().value;
  for (const { id, start, goal, endOffset } of plans.values()) {
    // Direct owns the header before a transfer. Even an identical first
    // Planner goal is then a new prompt, not a copy of the header.
    if (!goal || endOffset === 0 || review.has(id) || (!transferred && first === id && goal === snapshot.originalGoal) ||
        history.replacements.get(id)?.instruction === goal) continue;
    user(messages, start, goal);
  }
  for (const delivery of plannerDeliveries(snapshot.events).values()) {
    const { planning_id, sequence } = delivery.submission;
    if (planning_id && !history.removedInputSequences.has(sequence)) plans.get(planning_id)?.inputs.push(delivery);
  }
  for (const e of snapshot.events) {
    if (history.removedInputSequences.has(e.sequence)) continue;
    if (e.type === "planner_conversation_edited" && !e.first_turn) user(messages, e, e.instruction);
    if (e.type === "planner_steer_submitted" && e.planning_id && !e.request_id && !e.receipt_in_metadata) {
      plans.get(e.planning_id)?.inputs.push({ submission: e });
    }
  }
}

function executionInputs(snapshot: Snapshot, workers: Map<string, Worker>, messages: Message[]) {
  const withdrawn = withdrawnSteerSequences(snapshot.events);
  const events = withdrawn.size ? snapshot.events.filter(e => !withdrawn.has(e.sequence)) : snapshot.events;
  const index = indexExecutionEvents(events);
  const mergers = new Set(snapshot.mergers?.map(exec => exec.id));
  const filters = new Map<string, ReturnType<typeof activeNodeEventFilter>>();
  for (const e of events) {
    if (e.type === "started" || e.type === "merger_started") {
      const source = e.execution && workers.get(e.execution.id);
      if (source) source.start = e;
      continue;
    }
    if (!(e.type === "steered" || e.type === "node_messaged" || e.type === "merger_continued" ||
      (e.type === "invalidated" && e.human) || (e.type === "conversation_edited" && !e.first_turn))) continue;
    const owner = e.type === "steered" ? e.execution_id : index.executionId(snapshot.nodes, e);
    const source = owner ? workers.get(owner) : undefined;
    const node = e.target ?? e.node;
    if (owner && (!source || source.inherited || (node && source.node !== node))) continue;
    const merger = owner && mergers.has(owner);
    // A bounded anchor can retain Steers submitted *after* the edited
    // Follow-up. Its actual rows, not a submission range, select them below.
    if (node && !merger && !(e.type === "steered" && source?.endOffset !== undefined)) {
      let keep = filters.get(node);
      if (!keep) { keep = activeNodeEventFilter(snapshot, node); filters.set(node, keep); }
      if (!keep(e)) continue;
    }
    const continuation = merger && !e.request_id && index.steers.get(owner)?.[0] === e;
    if (e.type === "steered" && source && !continuation) {
      const receipt = index.receiptFor({ id: `event-${e.sequence}`, role: "user", text: e.instruction ?? "",
        executionId: owner, delivery: "steered", steerRequestId: e.request_id });
      source.inputs.push({ submission: e, receipt });
    } else if (e.type !== "steered" || !e.request_id) {
      // One dispatch can merge several passive prompts into an internal row.
      user(messages, e, e.instruction);
      if (source && compare(e, source.start) > 0) source.start = e;
    }
  }
}

/** Events own user text and cross-log positions. Pi owns the order of
 * displayed turns within each log. Give a prompt and its replies one
 * nondecreasing position, so an overtaken Follow-up cannot sort back ahead. */
function appendLog(messages: Message[], source: Planner | Worker, content: string, receipts?: LegacyPlannerSteers) {
  const tagged = new Map<string, Submission>();
  // Anonymous records have no stronger evidence than an occurrence in this
  // source. A tagged request never enters this queue, even on a failed join.
  const legacy = new Map<string, Submission[]>();
  for (const input of source.inputs) {
    if (input.receipt?.status === "failed" || input.receipt?.status === "withdrawn") continue;
    if (source.kind === "execution" && source.retained && !source.retained.has(input.submission.sequence)) continue;
    const request = input.submission.request_id;
    if (request) tagged.set(request, input);
    else {
      const text = input.submission.instruction?.trim() ?? "";
      const queue = legacy.get(text) ?? [];
      queue.push(input);
      legacy.set(text, queue);
    }
  }
  const state = freshSegmentState({ source: source.id, text: content, startOffset: 0 });
  const { currentItems } = parseTranscriptChunkLines(content.split("\n"), state.items, state.pendingTools, state, {
    showUserTurns: true, skipFirstUser: false,
    ...(source.kind === "execution" ? { executionId: source.id, userTurnRequestIds: [...tagged.keys()],
      skipLeadingUserTurn: !source.inherited, userTurnTexts: source.inherited ? undefined : [...legacy.keys()] }
      : { legacyPlannerSteers: receipts }),
  });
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
      if (!request && source.kind === "planner" && row === currentItems[0]) continue;
      const input = request ? tagged.get(request) : legacy.get(row.content ?? "")?.shift();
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
    runtimeService.getPlanningOutput(plan.id, { kind: "forward", offset, limit }), plan.endOffset);
}

async function plannerExport(snapshot: Snapshot, trace: boolean) {
  const history = trace ? undefined : plannerBranch(snapshot.events);
  const receipts = trace ? undefined : legacyPlannerReceipts(snapshot.events);
  const ids = new Set(plannerTurnIds(snapshot.events));
  const latest = snapshot.planningId || snapshot.planning?.planningId;
  if (latest) ids.add(latest);
  const summaries = new Map<string, PlanningSummary>();
  const first = new Map<string, GraphEvent>();
  for (const e of snapshot.events) {
    const id = e.planning?.planningId || e.planning_id;
    if (!id || e.type === "planner_steer_status") continue;
    if (!first.has(id)) first.set(id, e);
    if (e.planning && !summaries.get(id)?.goal) summaries.set(id, e.planning);
    if (trace && e.planning?.roles?.planner) ids.add(id);
  }
  const plans = new Map<string, Planner>();
  const serial = deduceRouteType(snapshot) === "serial";
  for (const id of ids) {
    if (history?.removedPlanningIds.has(id)) continue;
    const planning = summaries.get(id) ?? (snapshot.planning?.planningId === id ? snapshot.planning : undefined);
    // The serial router also issues planning IDs, without creating a Planner transcript.
    if (serial && !planning?.roles?.planner) continue;
    const event = first.get(id);
    const start = { timestamp: planning?.createdAt ?? event?.timestamp ?? 0, sequence: event?.sequence ?? 0 };
    plans.set(id, { kind: "planner", id, start, goal: planning?.goal, inputs: [], endOffset: plannerLogEnd(history, id) });
  }
  // Only pre-cut edits need neighbouring raw logs. Replay through the same
  // branch projection as the transcript, before authorizing any fallbacks.
  if (history && plannerReplayEdits(history).length) {
    const windows = new Map<string, TranscriptWindow>();
    for (const plan of plans.values()) windows.set(plan.id, await readPlanner(plan));
    const transcript = planningTranscript(snapshot.runId, [...plans.keys()], { branch: history, receipts });
    const active = splitPlanningSegments(transcript.compose(windows));
    const selected = new Map(active?.map(({ source, text }) => [source, text]));
    for (const [id, plan] of plans) {
      const text = selected.get(id);
      if (text !== undefined) {
        // A rewritten legacy steer can be absent from the selected log but
        // still present in the event projection. Don't re-emit it as unread.
        plan.replay = { text, clipped: text.length < windows.get(id)!.text.length };
        continue;
      }
      plans.delete(id);
      const sequence = history.replacements.get(id)?.sequence;
      if (sequence !== undefined) history.removedInputSequences.add(sequence);
    }
  }
  return { history, receipts, plans };
}

async function renderConversation(id: string, trace: boolean) {
  const snapshot = await runtimeService.exportHistory(id);
  if (snapshot.runId !== id) throw new Error(t("执行记录与请求不匹配"));
  const branch = snapshot.events.find(event => event.type === "conversation_branched");
  const { history, receipts, plans } = await plannerExport(snapshot, trace);
  const attempts: ConversationExecution[] = trace ? [...snapshot.executions] :
    [...new Set(snapshot.executions.map(exec => exec.node))].flatMap(node => nodeConversationExecutions(snapshot, node));
  const superseded = new Set(snapshot.supersededExecutionIds);
  attempts.push(...(snapshot.mergers ?? []).filter(exec => trace || !superseded.has(exec.id)));
  const workers = new Map<string, Worker>();
  for (const exec of attempts) workers.set(exec.id, {
    kind: "execution", id: exec.id, node: exec.node, inherited: exec.id === branch?.execution_id,
    start: { timestamp: exec.startedAt, sequence: 0 }, inputs: [], endOffset: exec.historyEndOffset,
    retained: exec.retainedSteerSequences, fallback: exec.output,
  });
  const sources: (Planner | Worker)[] = [...plans.values(), ...workers.values()];
  const transferred = branch?.planner_history_bytes !== undefined;
  if (transferred && branch.execution_id) sources.unshift({
    kind: "execution", id: branch.execution_id, inherited: true, start: branch, inputs: [],
    endOffset: trace ? undefined : branch.planner_history_bytes,
  });

  const messages: Message[] = [];
  if (history) {
    user(messages, { timestamp: 0, sequence: 0 }, snapshot.originalGoal);
    plannerInputs(snapshot, history, plans, transferred, messages);
    executionInputs(snapshot, workers, messages);
  }
  const logs: { kind: string; id: string; content: string }[] = [];
  for (const source of sources) {
    const { text } = source.kind === "planner" ? source.replay ?? await readPlanner(source) :
      await readLog((offset, limit, endOffset) => runtimeService.getExecutionOutput(id, source.id,
        { kind: "forward", offset, limit, endOffset }), source.endOffset);
    // Never fall back from a retained prefix to the abandoned full output.
    const content = source.kind === "execution" && source.endOffset === undefined ? text || source.fallback || "" : text;
    if (trace) logs.push({ kind: source.kind, id: source.id, content });
    else appendLog(messages, source, content, receipts?.[source.id]);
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
    const session = await runtimeService.exportPiSession(id);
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
