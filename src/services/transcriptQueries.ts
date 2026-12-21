import { t } from "../i18n";
import type { ExecutionOutputPage, PlanningOutputPage } from "./apiContract.generated";
import type { TranscriptProjectionMode } from "./transcriptWindow";

type Read = <T>(command: "get_execution_output" | "get_planning_output",
  body: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;

type Page = ({ kind: "forward"; offset: number } | { kind: "tail"; before?: number }) &
  { limit?: number; projection?: TranscriptProjectionMode };
type Query = Page | { kind: "hydrate"; ranges: ReadonlyArray<readonly [number, number]> };
type ExecutionQuery = (Query | { kind: "full" }) & { endOffset?: number };

function pageBody(query: Query) {
  if (query.kind === "hydrate") return { ranges: query.ranges };
  return {
    ...(query.kind === "tail" ? { tail: true, offset: 0, before: query.before } : { offset: query.offset }),
    limit: query.limit, projection: query.projection,
    ...(query.projection === "summary" ? { summaryOnly: true } : {}),
  };
}

/** Validate ownership once for every consumer, including card bodies,
 * notifications and exports. Window continuity depends on the reader. */
export function createTranscriptQueries(request: Read) {
  return {
    async getExecutionOutput(runId: string, executionId: string, query: ExecutionQuery, signal?: AbortSignal) {
      const read = query.kind === "full" ? { full: true, offset: 0 }
        : { full: query.kind === "hydrate" ? undefined : false, ...pageBody(query) };
      const page = await request<ExecutionOutputPage>("get_execution_output",
        { runId, executionId, endOffset: query.endOffset, ...read }, signal);
      if (page?.runId !== runId || page.executionId !== executionId ||
          (query.endOffset !== undefined && page.nextOffset > query.endOffset)) throw new Error(t("执行记录与请求不匹配"));
      return page;
    },
    async getPlanningOutput(planningId: string, query: Query, signal?: AbortSignal) {
      const page = await request<PlanningOutputPage>("get_planning_output",
        { planningId, role: "planner", ...pageBody(query) }, signal);
      if (page?.planningId !== planningId || page.role !== "planner") throw new Error(t("执行记录与请求不匹配"));
      return page;
    },
  };
}
