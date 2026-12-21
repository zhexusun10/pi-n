import type { Snapshot } from "../types";
import { t } from "../i18n";
import { plannerBranch, plannerTurnIds, reviewPlanningIds, type PlannerBranch } from "../lib/plannerHistory";
import { activePlannerOutput } from "../lib/plannerOutput";
import { plannerDeliveries } from "../lib/steerDelivery";
import { splitPlanningSegments } from "./planningSegments";
import { stripLeadingAttachmentPrefix } from "../utils/attachmentPath";
import { getTauriInvoke } from "./apiBase";
import { activeNodeEventFilter, nodeConversationExecutions, type ConversationExecution } from "./conversationBranch";
import { ambientHookSummary } from "./ambientHookMessage";
import { deduceRouteType } from "./executionRoute";
import { triggerBrowserDownload } from "./imageActions";
import { runtimeService } from "./runtime";
import { legacyPlannerReceipts } from "./plannerText";
import { parseTranscriptChunkLines } from "./transcriptParser";

const PAGE = 512 * 1024;
type Page = { startOffset: number; nextOffset: number; totalBytes: number; content: string };

// Pin the first observed end so exporting a live log cannot chase the writer forever.
async function readLog(read: (offset: number, limit: number, end?: number) => Promise<Page>, end?: number) {
  if (end === 0) return "";
  const chunks: string[] = [];
  let offset = 0;
  do {
    const page = await read(offset, Math.min(PAGE, end === undefined ? PAGE : end - offset), end);
    end = Math.min(end ?? Infinity, page.totalBytes);
    if (page.startOffset !== offset || !Number.isSafeInteger(end) || !Number.isSafeInteger(page.nextOffset) ||
      page.nextOffset < offset || (page.nextOffset === offset && offset !== end)) throw new Error(t("执行轨迹不完整，请重试。"));
    // Forward reads have a minimum of four bytes. The last read can cross
    // an edited UTF-8 boundary by up to three bytes.
    if (page.nextOffset > end) {
      const bytes = new TextEncoder().encode(page.content);
      chunks.push(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end - offset)));
    } else chunks.push(page.content);
    offset = page.nextOffset;
  } while (offset < end);
  return chunks.join("");
}

function humanTurns(snapshot: Snapshot, transferred: boolean, history: PlannerBranch) {
  const turns = [{ text: snapshot.originalGoal, time: 0 }];
  const review = reviewPlanningIds(snapshot.events);
  const withdrawnSequences = new Set(snapshot.events.filter(e => e.type === "steers_withdrawn")
    .flatMap(e => e.message_sequences ?? []));
  const deliveries = plannerDeliveries(snapshot.events);
  // Resolve each node's branch once, while keeping cross-node events in durable order.
  const nodeFilters = new Map<string, ReturnType<typeof activeNodeEventFilter>>();
  const seenPlanning = new Set<string>();
  for (const e of snapshot.events) {
    if (history.removedInputSequences.has(e.sequence) ||
      (e.planning && history.removedPlanningIds.has(e.planning.planningId)) ||
      (e.type === "steered" && withdrawnSequences.has(e.sequence)) ||
      (e.type === "planner_steer_submitted" && e.request_id && deliveries.get(e.request_id)?.status === "withdrawn")) continue;
    if (e.planning?.goal && !review.has(e.planning.planningId) && !seenPlanning.has(e.planning.planningId)) {
      // A transferred Run's opening was in Direct. Its first Planner goal
      // is always a separate instruction, even if the text is repeated.
      // The edit event already supplies the replacement instruction.
      if ((transferred || seenPlanning.size || e.planning.goal !== snapshot.originalGoal) &&
        history.replacementGoals.get(e.planning.planningId) !== e.planning.goal) {
        turns.push({ text: e.planning.goal, time: e.timestamp });
      }
      seenPlanning.add(e.planning.planningId);
    }
    if (e.instruction && (["steered", "node_messaged", "planner_steer_submitted", "merger_continued"].includes(e.type) ||
      (e.type === "invalidated" && e.human) || (["conversation_edited", "planner_conversation_edited"].includes(e.type) && !e.first_turn))) {
      const node = e.target ?? e.node;
      if (node && ["steered", "node_messaged", "invalidated", "conversation_edited"].includes(e.type)) {
        let keep = nodeFilters.get(node);
        if (!keep) { keep = activeNodeEventFilter(snapshot, node); nodeFilters.set(node, keep); }
        if (!keep(e)) continue;
      }
      turns.push({ text: e.instruction, time: e.timestamp });
    }
  }
  return turns.map(turn => ({ ...turn, text: stripLeadingAttachmentPrefix(turn.text).trim() })).filter(turn => turn.text);
}

async function renderConversation(id: string, trace: boolean) {
  const snapshot = await runtimeService.exportHistory(id);
  if (snapshot.runId !== id) throw new Error(t("执行记录与请求不匹配"));
  const branch = snapshot.events.find(event => event.type === "conversation_branched");
  const inheritedId = branch?.execution_id;
  const transferred = branch?.planner_history_bytes !== undefined;
  const history = trace ? undefined : plannerBranch(snapshot.events);
  const turns = history ? humanTurns(snapshot, transferred, history) : [];
  const receipts = trace ? undefined : legacyPlannerReceipts(snapshot.events);
  const messages = turns.map(({ text, time }) => ({ role: "User", text: ambientHookSummary(text), time }));
  // The Direct header isn't a receipt for a later Planner reply.
  const remaining = transferred ? turns.filter(turn => turn.time !== 0) : [...turns];
  const logs: { kind: string; id: string; content: string }[] = [];
  const add = (kind: string, source: string, content: string, time: number) => {
    if (trace) { logs.push({ kind, id: source, content }); return; }
    // Imported history stores the retained turns inline, not as new input events.
    // Ordinary worker logs still require a matching human prompt receipt.
    const inherited = kind === "execution" && source === inheritedId;
    const { currentItems } = parseTranscriptChunkLines(content.split("\n"), [], new Map(), {
      source, byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
      finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
      userMessageStarts: new Set(), compacting: false,
    }, { showUserTurns: true, skipFirstUser: false, userTurnTexts: inherited ? undefined : turns.map(turn => turn.text),
      ...(kind === "execution" ? { userTurnRequestIds: [] } : { legacyPlannerSteers: receipts?.[source] }) });
    for (const item of currentItems) {
      if (item.type !== "text" || !item.content?.trim() || item.rawOutput || item.isError) continue;
      if (item.role === "user") {
        if (inherited) {
          const text = stripLeadingAttachmentPrefix(item.content).trim();
          if (text) messages.push({ role: "User", text: ambientHookSummary(text), time });
          continue;
        }
        const i = remaining.findIndex(turn => turn.text === item.content);
        if (i !== -1) time = Math.max(time, remaining.splice(i, 1)[0].time);
      } else if (item.role === "assistant") messages.push({ role: "Assistant", text: item.content, time });
    }
  };
  const readExecution = (executionId: string, endOffset?: number) => readLog(async (offset, limit, end) => {
    const page = await runtimeService.getExecutionOutput(id, executionId, offset, undefined, false, false, undefined, limit, end);
    if (page.runId !== id || page.executionId !== executionId) throw new Error(t("执行记录与请求不匹配"));
    return page;
  }, endOffset);
  if (inheritedId && branch?.planner_history_bytes !== undefined) {
    add("execution", inheritedId, await readExecution(inheritedId, branch.planner_history_bytes), branch.timestamp);
  }
  const planners = new Set(plannerTurnIds(snapshot.events));
  if (snapshot.planningId || snapshot.planning?.planningId) planners.add((snapshot.planningId || snapshot.planning?.planningId)!);
  if (trace) {
    for (const event of snapshot.events) if (event.planning?.roles?.planner) planners.add(event.planning.planningId);
  }
  // Old edits need the neighbouring turns to locate their cut. Current
  // edits can stream each retained file separately up to its saved cursor.
  const replay = history?.edits.some(edit => !edit.cut || (edit.cut.prefix && edit.cut.prefix.end_offset === undefined));
  const parts: string[] = [];
  const starts = new Map<string, number>();
  for (const planningId of planners) {
    if (history?.removedPlanningIds.has(planningId)) continue;
    const planning = snapshot.events.find(e => e.planning?.planningId === planningId)?.planning ?? snapshot.planning;
    // The serial router also issues planning IDs, without creating a planner transcript.
    if (deduceRouteType(snapshot) === "serial" && !planning?.roles?.planner) continue;
    const content = await readLog(async (offset, limit) => {
      const page = await runtimeService.getPlanningOutput(planningId, "planner", offset, undefined, false, undefined, limit);
      if (page.planningId !== planningId || page.role !== "planner") throw new Error(t("执行记录与请求不匹配"));
      return page;
    }, history?.prefixes.get(planningId)?.end_offset);
    if (!replay) add("planner", planningId, content, planning?.createdAt ?? 0);
    else {
      starts.set(planningId, planning?.createdAt ?? 0);
      parts.push(JSON.stringify({ type: "pi_n_planning_source", planningId, startOffset: 0 }), content);
    }
  }
  if (replay && history) {
    const active = activePlannerOutput(parts.join("\n"), history.edits, { planningIds: [...starts.keys()], receipts });
    for (const { source, text } of splitPlanningSegments(active) ?? []) add("planner", source, text, starts.get(source) ?? 0);
  }
  const attempts: ConversationExecution[] = trace ? [...snapshot.executions] :
    [...new Set(snapshot.executions.map(exec => exec.node))].flatMap(node => nodeConversationExecutions(snapshot, node));
  for (const exec of [...attempts, ...(snapshot.mergers ?? [])] as ConversationExecution[]) {
    const content = await readExecution(exec.id, exec.historyEndOffset);
    // A retained edit prefix must never fall back to the uncut attempt's output.
    add("execution", exec.id, exec.historyEndOffset === undefined ? content || exec.output || "" : content, exec.startedAt);
  }
  if (trace) return JSON.stringify({ version: 1, conversations: [{ snapshot, logs }] });
  // Keep the title literal in its heading, but preserve Markdown in message bodies.
  const title = (snapshot.title?.trim() || id).replace(/\s+/g, " ").replace(/[\\`*_\[\]<>#!&~|]/g, "\\$&");
  return [`# ${title}`, ...messages.sort((a, b) => a.time - b.time)
    .map(({ role, text }) => `## ${role === "User" ? t("用户") : t("助手")}\n\n${text}`)].join("\n\n");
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
