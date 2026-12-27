// Project the loaded log window without modifying its byte cursors.
import { plannerSourceMarker } from "../services/plannerText";
import { utf8Bytes } from "./BoundedLruCache";
import { plannerBranch, plannerBranchFromEdits, plannerLogEnd, type PlannerEdit, type PlannerEvent } from "./plannerHistory";
export { plannerHistoryIds, plannerTurnIds, reviewPlanningIds, PLANNER_TURN_EVENTS, type PlannerEdit, type PlannerEvent } from "./plannerHistory";

export function plannerConversationEdits(events: readonly PlannerEvent[]) {
  return plannerBranch(events).edits;
}

/** Occurrences cover the whole log, never a loaded tail. */
function startsAtConversationBeginning(line: string, firstPlanningId?: string) {
  const marker = plannerSourceMarker(line);
  return !!marker && marker.planningId === firstPlanningId && marker.startOffset === 0;
}

/** Only the active opening revision can supply the user row that duplicates
 * the conversation header. A tail of that revision can start at a steer. */
export function plannerOutputStartsAtActiveGoal(output: string, firstPlanningId?: string): boolean {
  return startsAtConversationBeginning(output.split("\n", 1)[0], firstPlanningId);
}

export function activePlannerOutput(
  output: string,
  edits: readonly PlannerEdit[],
  options: { firstPlanningId?: string; planningIds?: readonly string[] } = {},
): string {
  if (!edits.length) return output;
  const lines = output.split("\n");
  const removed = new Array<boolean>(lines.length).fill(false);
  const segments: { line: number; planningId: string; startOffset?: number }[] = [];
  for (const [line, raw] of lines.entries()) {
    const marker = plannerSourceMarker(raw);
    if (marker) segments.push({ line, ...marker });
  }
  const end = lines.length - Number(lines.at(-1) === "");
  const branch = plannerBranchFromEdits(edits);
  const owner = options.firstPlanningId ?? options.planningIds?.[0];
  // An anonymous tail cannot prove it is outside an abandoned suffix.
  if (!segments.length && !owner && (branch.prefixes.size || branch.removedPlanningIds.size)) return "";
  const sources = segments.length ? segments : [{ line: 0, planningId: owner ?? "", startOffset: 0 }];
  for (const [index, segment] of sources.entries()) {
    const limit = plannerLogEnd(branch, segment.planningId);
    if (limit === undefined) continue;
    const stop = sources[index + 1]?.line ?? end;
    const first = segments.length ? segment.line + 1 : 0;
    let offset = segment.startOffset ?? 0;
    let line = first;
    while (line < stop && offset < limit) {
      offset += utf8Bytes(lines[line]);
      if (offset > limit) break;
      offset++; // JSONL newline
      line++;
    }
    removed.fill(true, line === first ? segment.line : line, stop);
  }
  return lines.filter((_, index) => !removed[index]).join("\n");
}
