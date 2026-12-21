// Project the loaded log window without modifying its byte cursors.
import { plannerUserRows, plannerContentText, stripPlannerContext, type LegacyPlannerReceipts } from "../services/plannerText";
import { plannerBranch, type PlannerEdit, type PlannerEvent } from "./plannerHistory";
export { plannerHistoryIds, plannerTurnIds, reviewPlanningIds, PLANNER_TURN_EVENTS, type PlannerEdit, type PlannerEvent } from "./plannerHistory";

export function plannerConversationEdits(events: readonly PlannerEvent[]) {
  return plannerBranch(events).edits;
}

interface PlannerSourceSegment { line: number; planningId: string; startOffset?: number }

function plannerSourceSegments(lines: readonly string[]): PlannerSourceSegment[] {
  const segments: PlannerSourceSegment[] = [];
  lines.forEach((line, index) => {
    if (!line.startsWith('{"type":"pi_n_planning_source"')) return;
    try {
      const marker = JSON.parse(line);
      if (marker.type === "pi_n_planning_source" && typeof marker.planningId === "string") {
        segments.push({ line: index, planningId: marker.planningId, startOffset: marker.startOffset });
      }
    } catch { /* Ignore malformed marker line. */ }
  });
  return segments;
}

/** Occurrence counts cover the whole log, so they only apply when the output
 * demonstrably starts at the conversation's first revision. */
function startsAtConversationBeginning(firstLine: string, firstPlanningId?: string): boolean {
  if (!firstPlanningId) return false;
  try {
    const marker = JSON.parse(firstLine);
    return marker.type === "pi_n_planning_source" && marker.planningId === firstPlanningId && marker.startOffset === 0;
  } catch { return false; }
}

/** Only the active opening revision can supply the user row that duplicates
 * the conversation header. A tail of that revision can start at a steer. */
export function plannerOutputStartsAtActiveGoal(
  output: string, firstPlanningId: string | undefined, edits: readonly PlannerEdit[],
): boolean {
  let activeId = firstPlanningId;
  for (const edit of edits) {
    if (edit.firstTurn) activeId = edit.nextPlanningId;
  }
  return startsAtConversationBeginning(output.split("\n", 1)[0], activeId);
}

export function activePlannerOutput(
  output: string,
  edits: PlannerEdit[],
  options: { firstPlanningId?: string; planningIds?: readonly string[]; receipts?: LegacyPlannerReceipts } = {},
): string {
  if (!edits.some(edit => edit.cut || edit.old_instruction !== undefined || edit.firstTurn)) return output;
  const lines = output.split("\n");
  const removed = new Array<boolean>(lines.length).fill(false);
  const segments = plannerSourceSegments(lines);
  const legacy = edits.some(edit => !edit.cut);
  const needsRows = legacy || edits.some(edit => edit.cut?.prefix);
  const rows = needsRows ? Array.from(plannerUserRows(lines, options.receipts), ({ line, segmentStart, timestamp, content, steerId }) => ({
    line, segmentStart, timestamp, steerId, text: legacy ? stripPlannerContext(plannerContentText(content)) : "",
  })) : [];
  const complete = startsAtConversationBeginning(lines[0], options.firstPlanningId ?? options.planningIds?.[0]);
  const positions = new Map(options.planningIds?.map((id, index) => [id, index]));
  const end = lines.length - Number(lines.at(-1) === "");
  for (const edit of edits) {
    if (edit.cut) {
      const { prefix, removed_planning_ids } = edit.cut;
      const abandoned = new Set(removed_planning_ids);
      const sources = segments.length ? segments : [{ line: 0, planningId: options.firstPlanningId ?? "" }];
      for (const [index, segment] of sources.entries()) {
        const stop = sources[index + 1]?.line ?? end;
        if (abandoned.has(segment.planningId)) {
          removed.fill(true, segment.line, stop);
          continue;
        }
        if (!prefix || (segment.planningId && segment.planningId !== prefix.planning_id)) continue;
        // A paged suffix can start after the edited message and contain no
        // user rows. Byte cursors always refer to the unprojected JSONL.
        if (prefix.end_offset !== undefined && segment.startOffset !== undefined && segment.startOffset >= prefix.end_offset) {
          removed.fill(true, segment.line, stop);
          continue;
        }
        const row = rows.find(item => item.segmentStart === segment.line && item.steerId === prefix.request_id);
        if (row) removed.fill(true, row.line, stop);
      }
      continue;
    }
    if (edit.old_instruction === undefined && !edit.firstTurn) continue;
    const replacementPosition = edit.nextPlanningId ? positions.get(edit.nextPlanningId) : undefined;
    // The replacement can be outside the loaded window. Its place in history
    // still protects any loaded revision that follows it.
    const resume = segments.find(segment => {
      const position = positions.get(segment.planningId);
      return segment.planningId === edit.nextPlanningId ||
        (position !== undefined && replacementPosition !== undefined && position >= replacementPosition);
    })?.line ?? end;
    if (resume === 0) continue;
    if (edit.firstTurn) {
      removed.fill(true, 0, resume);
      continue;
    }
    const old = edit.old_instruction ?? "";
    const candidates = rows.filter(row => row.line < resume);
    const textual = candidates.filter(row => row.text === old || (old && row.text.endsWith(`\n${old}`)));
    const timestamp = edit.fromMessageTimestamp;
    // An equal-text row with a different timestamp is a different turn. Use
    // text alone for older log rows that do not carry the recorded identity.
    const occurrence = edit.fromOccurrence !== undefined && complete ? textual[edit.fromOccurrence] : undefined;
    const timed = timestamp === undefined ? [] : candidates.filter(item => item.timestamp === timestamp);
    const timedMatch = timed.length === 1 ? timed[0] : textual.find(item => timed.includes(item));
    const lacksConflictingTimestamp = (item: typeof rows[number]) => timestamp === undefined || item.timestamp === undefined;
    const row = timedMatch
      ?? (occurrence && lacksConflictingTimestamp(occurrence) ? occurrence : undefined)
      ?? textual.find(item => !removed[item.line] && lacksConflictingTimestamp(item));
    if (row) {
      // If the selected row opens a complete revision, remove its source
      // marker too. Otherwise a fallback prompt or Markdown export can revive
      // the abandoned goal. A partial tail or an inline steer cannot prove it.
      const opens = !row.steerId && segments.some(segment => segment.line === row.segmentStart && segment.startOffset === 0)
        && candidates.find(item => item.segmentStart === row.segmentStart) === row;
      if (!removed[row.line]) removed.fill(true, opens ? row.segmentStart : row.line, resume);
      continue;
    }
    // A paged window can contain only the later abandoned turns. Cut from the
    // earliest one we can identify by timestamp or durable planning ID.
    let cutStart = resume;
    if (timestamp !== undefined) {
      const laterRow = candidates.find(item => !removed[item.line] &&
        item.timestamp !== undefined && item.timestamp > timestamp);
      if (laterRow) {
        const hasEarlierRowInSegment = candidates.some(item =>
          item.segmentStart === laterRow.segmentStart && item.line < laterRow.line,
        );
        cutStart = hasEarlierRowInSegment ? laterRow.line : laterRow.segmentStart;
      }
    }
    if (edit.abandonedPlanningIds?.length) {
      const abandonedSet = new Set(edit.abandonedPlanningIds);
      const abandonedSegment = segments.find(segment =>
        segment.line < resume && !removed[segment.line] && abandonedSet.has(segment.planningId),
      );
      if (abandonedSegment) cutStart = Math.min(cutStart, abandonedSegment.line);
    }
    removed.fill(true, cutStart, resume);
  }
  return lines.filter((_, index) => !removed[index]).join("\n");
}
