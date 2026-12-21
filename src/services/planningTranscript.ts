import { t } from "../i18n";
import { plannerReplayEdits, type PlannerBranch } from "../lib/plannerHistory";
import { activePlannerOutput } from "../lib/plannerOutput";
import type { LegacyPlannerReceipts } from "./plannerText";
import { runtimeService } from "./runtime";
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
export function planningTranscript(runId: string, planningIds: string[], { branch, receipts, livePlanningId }: {
  branch?: PlannerBranch;
  receipts?: LegacyPlannerReceipts;
  livePlanningId?: string;
} = {}) {
  const endOf = (id: string) => branch?.prefixes.get(id)?.end_offset;
  const fixed = (id: string) => endOf(id) !== undefined;
  const activeLiveId = livePlanningId && planningIds.includes(livePlanningId) && !fixed(livePlanningId) ? livePlanningId : undefined;
  const sourceKey = (id: string) => fixed(id) ? `${id}@${endOf(id)}` : id;
  const sources = planningIds.map(sourceKey);
  const key = [runId, ...sources].join(":");
  const cacheKey = (id: string, mode?: TranscriptProjectionMode) => planningTranscriptKey(runId, sourceKey(id), mode);
  const cached = (id: string, mode?: TranscriptProjectionMode) =>
    transcriptFromCache(planningTranscriptCache.get(cacheKey(id, mode)));
  const store = (id: string, window: TranscriptWindow) =>
    planningTranscriptCache.set(cacheKey(id, normalizeTranscriptProjection(window)), cacheTranscriptWindow(window));

  function initial(id: string, summary: boolean) {
    const full = cached(id);
    if (full && (!summary || full.start === 0)) return full;
    return (summary ? cached(id, "summary") : null) ?? (id === activeLiveId ? null : cached(id, "cards")) ?? full;
  }

  async function read(id: string, { signal, offset, before, limit, projection }: PageRequest) {
    const end = endOf(id);
    const tail = offset === undefined || end !== undefined;
    const cursor = end === undefined ? before : Math.min(before ?? end, end);
    const page = await runtimeService.getPlanningOutput(id, "planner", tail ? 0 : offset, signal, tail, cursor, limit, projection);
    if (page.planningId !== id || page.role !== "planner") throw new Error(t("执行记录与请求不匹配"));
    if (end === undefined) return page;
    const totalBytes = Math.min(page.totalBytes, end);
    if (page.nextOffset !== Math.min(cursor ?? end, totalBytes)) throw new Error(t("执行记录与请求不匹配"));
    return { ...page, totalBytes, complete: page.nextOffset === totalBytes, running: false };
  }

  async function hydrate(id: string, ranges: [number, number][], signal: AbortSignal) {
    const end = endOf(id);
    if (end !== undefined && ranges.some(([, stop]) => stop > end)) throw new Error(t("执行记录与请求不匹配"));
    const page = await runtimeService.hydratePlanningRanges(id, "planner", ranges, signal);
    if (page.planningId !== id || page.role !== "planner" || (end !== undefined && page.nextOffset > end)) {
      throw new Error(t("执行记录与请求不匹配"));
    }
    return page;
  }

  const edits = branch?.edits ?? [];
  const unresolved = plannerReplayEdits(branch);
  function compose(segments: ReadonlyMap<string, TranscriptWindow>) {
    return activePlannerOutput(composePlanningOutput(planningIds, segments), unresolved, { planningIds, receipts });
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
