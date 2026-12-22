import { t } from "../i18n";
import { plannerLogEnd, plannerReplayEdits, type PlannerBranch } from "../lib/plannerHistory";
import { activePlannerOutput } from "../lib/plannerOutput";
import { utf8Bytes } from "../lib/BoundedLruCache";
import type { ExecutionEventIndex } from "./executionIndex";
import { plannerDeliveryVisible, plannerRowKey } from "./plannerSteers";
import { legacyPlannerReceipts, plannerUserFrames, type LegacyPlannerReceipts } from "./plannerText";
import { transcriptApi } from "./backend/transcripts";
import { cacheTranscriptWindow, composePlanningOutput, planningTranscriptCache, planningTranscriptKey, transcriptFromCache } from "./transcriptCache";
import { normalizeTranscriptProjection, type TranscriptProjectionMode, type TranscriptWindow } from "./transcriptWindow";

type PageRequest = {
  signal: AbortSignal;
  offset?: number;
  before?: number;
  limit?: number;
  projection?: TranscriptProjectionMode;
};

/** A selected Planner branch is a list of independent logs. A retained
 * prefix is an immutable log in its own right. Its end is a raw byte cursor
 * even when a summary or card projection has a different encoded length. */
export function planningTranscript(runId: string, ids: readonly string[], {
  branch, deliveries, receipts = deliveries && legacyPlannerReceipts(deliveries), livePlanningId,
}: {
  branch?: PlannerBranch;
  deliveries?: ExecutionEventIndex["planner"];
  receipts?: LegacyPlannerReceipts;
  livePlanningId?: string;
} = {}) {
  const logs = new Map<string, { end?: number; unavailable: boolean; key: string }>();
  for (const id of ids) {
    if (branch?.removedPlanningIds.has(id)) continue;
    const end = plannerLogEnd(branch, id);
    const unavailable = branch?.prefixes.get(id)?.unavailable ?? false;
    logs.set(id, { end, unavailable, key: end === undefined ? id : `${id}@${unavailable ? "unavailable" : end}` });
  }
  const planningIds = [...logs.keys()];
  const sources = [...logs.values()].map(log => log.key);
  const key = [runId, ...sources].join(":");
  const fixed = (id: string) => logs.get(id)?.end !== undefined;
  const activeLiveId = livePlanningId && logs.has(livePlanningId) && !fixed(livePlanningId) ? livePlanningId : undefined;

  // Mounted windows and delayed page writes must obey the same boundary as
  // fresh reads. Never splice a projected string at a raw byte position.
  function accepts(id: string, window: TranscriptWindow | null | undefined) {
    const log = logs.get(id);
    if (!window || !log || log.unavailable) return false;
    return log.end === undefined || (window.end <= log.end && window.total <= log.end && (log.end > 0 || !window.text));
  }
  function cached(id: string, mode?: TranscriptProjectionMode) {
    const log = logs.get(id);
    if (!log || log.unavailable) return null;
    const window = transcriptFromCache(planningTranscriptCache.get(planningTranscriptKey(runId, log.key, mode)));
    return accepts(id, window) ? window : null;
  }
  function store(id: string, window: TranscriptWindow) {
    if (!accepts(id, window)) return;
    const cacheKey = planningTranscriptKey(runId, logs.get(id)!.key, normalizeTranscriptProjection(window));
    planningTranscriptCache.set(cacheKey, cacheTranscriptWindow(window));
  }

  function initial(id: string, summary: boolean) {
    const full = cached(id);
    if (full && (!summary || full.start === 0)) return full;
    return (summary ? cached(id, "summary") : null) ?? (id === activeLiveId ? null : cached(id, "cards")) ?? full;
  }

  async function read(id: string, { signal, offset, before, limit, projection }: PageRequest) {
    const log = logs.get(id);
    if (!log) throw new Error(t("执行记录与请求不匹配"));
    if (log.unavailable) return {
      planningId: id, role: "planner", startOffset: 0, nextOffset: 0, totalBytes: 0, content: "",
      complete: true, running: false, projection,
    };
    const { end } = log;
    const tail = offset === undefined || end !== undefined;
    const cursor = end === undefined ? before : Math.min(before ?? end, end);
    const page = await transcriptApi.getPlanningOutput(id, tail
      ? { kind: "tail", before: cursor, limit, projection } : { kind: "forward", offset, limit, projection }, signal);
    if (end === undefined) return page;
    const totalBytes = Math.min(page.totalBytes, end);
    if (page.nextOffset !== Math.min(cursor ?? end, totalBytes) || (!totalBytes && page.content)) throw new Error(t("执行记录与请求不匹配"));
    return { ...page, totalBytes, complete: page.nextOffset === totalBytes, running: false };
  }

  async function hydrate(id: string, ranges: [number, number][], signal: AbortSignal) {
    const log = logs.get(id);
    if (!log || log.unavailable || !ranges.length) throw new Error(t("执行记录与请求不匹配"));
    const { end } = log;
    if (end !== undefined && ranges.some(([, stop]) => stop > end)) throw new Error(t("执行记录与请求不匹配"));
    const page = await transcriptApi.getPlanningOutput(id, { kind: "hydrate", ranges }, signal);
    if (end !== undefined && page.nextOffset > end) throw new Error(t("执行记录与请求不匹配"));
    return page;
  }

  const edits = branch?.edits ?? [];
  const legacy = plannerReplayEdits(branch);
  const hidden = new Set<string>();
  if (branch && deliveries) for (const [id, delivery] of deliveries) {
    const source = delivery.submission.planning_id;
    if (source && logs.has(source) && !plannerDeliveryVisible(branch, delivery)) hidden.add(plannerRowKey(source, id));
  }
  function visibleInputs(output: string) {
    if (!hidden.size || (!receipts && !output.includes('"piNPlannerSteerId"'))) return output;
    // Omit both halves of a retired receipt without shifting any following
    // UTF-8 cursor. Neither the cached bytes nor the branch are mutated.
    const lines = output.split("\n");
    for (const { line, steerId, source } of plannerUserFrames(lines, receipts)) {
      if (steerId && source && hidden.has(plannerRowKey(source, steerId))) {
        lines[line] = " ".repeat(utf8Bytes(lines[line]));
      }
    }
    return lines.join("\n");
  }
  function compose(segments: ReadonlyMap<string, TranscriptWindow>) {
    const visible = planningIds.filter(id => accepts(id, segments.get(id)));
    const output = visibleInputs(composePlanningOutput(visible, segments));
    return legacy.length ? activePlannerOutput(output, legacy, { planningIds, receipts }) : output;
  }
  function cachedOutput() {
    const windows = new Map<string, TranscriptWindow>();
    for (const id of planningIds) {
      const window = cached(id);
      if (window) windows.set(id, window);
    }
    return compose(windows);
  }

  return { runId, planningIds, sources, key, edits, receipts, activeLiveId,
    fixed, cached, store, initial, read, hydrate, compose, cachedOutput };
}

export type PlanningTranscript = ReturnType<typeof planningTranscript>;
