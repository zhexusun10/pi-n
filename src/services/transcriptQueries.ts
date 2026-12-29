import { t } from "../i18n";
import { throwIfAborted } from "./requestTimeout";
import { MAX_HYDRATE_RANGES, MAX_HYDRATE_RAW_BYTES } from "../lib/transcriptLimits.generated";
import type { ExecutionOutputPage, PlanningOutputPage } from "./apiContract.generated";
import type { TranscriptProjectionMode } from "./transcriptWindow";

import type { ApiSend } from "./apiTypes";

type Read = ApiSend<"get_execution_output" | "get_planning_output">;

type Page = ({ kind: "forward"; offset: number } | { kind: "tail"; before?: number }) &
  { limit?: number; projection?: TranscriptProjectionMode };
type Query = Page | { kind: "hydrate"; ranges: ReadonlyArray<readonly [number, number]> };
type ExecutionQuery = (Query | { kind: "full" }) & { endOffset?: number };

function pageBody(query: Page) {
  return {
    ...(query.kind === "tail" ? { tail: true, offset: 0, before: query.before } : { offset: query.offset }),
    limit: query.limit, projection: query.projection,
  };
}

type Ranges = Extract<Query, { kind: "hydrate" }>["ranges"];

// A summary can contain many small cards or multiple large results. Never
// split a JSONL record, exceed either server budget or widen to a full log.
function* hydrationBatches(ranges: Ranges) {
  const ordered = [...ranges].sort(([a], [b]) => a - b);
  let first = 0, bytes = 0;
  for (const [i, [start, end]] of ordered.entries()) {
    const size = end - start;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || size <= 0 ||
        size > MAX_HYDRATE_RAW_BYTES) throw new Error("Invalid transcript hydration range");
    if (i - first === MAX_HYDRATE_RANGES || bytes + size > MAX_HYDRATE_RAW_BYTES) {
      yield ordered.slice(first, i);
      first = i;
      bytes = 0;
    }
    bytes += size;
  }
  if (ordered.length) yield ordered.slice(first);
}

async function hydrate<T extends ExecutionOutputPage | PlanningOutputPage>(
  ranges: Ranges, signal: AbortSignal | undefined, read: (batch: Ranges) => Promise<T>,
): Promise<T> {
  const parts: string[] = [];
  let last: T | undefined;
  let startOffset = Infinity, nextOffset = 0;
  for (const batch of hydrationBatches(ranges)) {
    throwIfAborted(signal);
    const page = await read(batch);
    if (page.projection !== "hydrated" || page.totalBytes < nextOffset) throw new Error(t("执行记录与请求不匹配"));
    startOffset = Math.min(startOffset, page.startOffset);
    nextOffset = Math.max(nextOffset, page.nextOffset);
    parts.push(page.content);
    last = page;
  }
  if (!last) throw new Error("Missing transcript hydration ranges");
  return { ...last, startOffset, nextOffset, content: parts.join("") };
}

/** Validate ownership once for every consumer, including card bodies,
 * notifications and exports. Window continuity depends on the reader. */
export function createTranscriptQueries(request: Read) {
  return {
    async getExecutionOutput(runId: string, executionId: string, query: ExecutionQuery, signal?: AbortSignal) {
      const read = async (body: Record<string, unknown>) => {
        const page = await request("get_execution_output",
          { runId, executionId, endOffset: query.endOffset, ...body }, signal);
        if (page?.runId !== runId || page.executionId !== executionId ||
            (query.kind !== "hydrate" && page.projection === "hydrated") ||
            (query.endOffset !== undefined && page.nextOffset > query.endOffset)) throw new Error(t("执行记录与请求不匹配"));
        return page;
      };
      if (query.kind === "hydrate") return hydrate(query.ranges, signal, ranges => read({ ranges }));
      return read(query.kind === "full" ? { full: true, offset: 0 } : { full: false, ...pageBody(query) });
    },
    async getPlanningOutput(planningId: string, query: Query, signal?: AbortSignal) {
      const read = async (body: Record<string, unknown>) => {
        const page = await request("get_planning_output",
          { planningId, role: "planner", ...body }, signal);
        if (page?.planningId !== planningId || page.role !== "planner" ||
            (query.kind !== "hydrate" && page.projection === "hydrated")) throw new Error(t("执行记录与请求不匹配"));
        return page;
      };
      if (query.kind === "hydrate") return hydrate(query.ranges, signal, ranges => read({ ranges }));
      return read(pageBody(query));
    },
  };
}
