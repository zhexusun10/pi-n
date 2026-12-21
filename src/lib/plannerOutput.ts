// Planner output filtering logic
// Extracted for use in tests without requiring TSX support
import { plannerUserRows, plannerContentText, stripPlannerContext, type LegacyPlannerReceipts } from "../services/plannerText";

export type PlannerEvent = {
  type?: string;
  planning_id?: string;
  old_instruction?: string;
  first_turn?: boolean;
  from_message_timestamp?: number;
  from_occurrence?: number;
  planning?: { planningId?: string; createdAt?: number; goal?: string; roles?: Record<string, unknown> | null } | null;
};

/** Planner attempts whose durable output belongs to the Run conversation.
 *
 * Session metrics reuse this set and add progress events, because they also
 * time a turn before it reaches one of these settled/committed records. */
export const PLANNER_TURN_EVENTS: ReadonlySet<string> = new Set([
  "created", "graph_revised", "planner_review_started", "planner_turn_aborted", "planning_failed",
]);

/** Post-task review attempts, in event order. A review continues the Planner
 * conversation but is a new section of it, so the saved transcript separates
 * its durable output from the turns that produced the published graph.
 * Ordinary revisions and follow-ups continue the conversation without one. */
export function reviewPlanningIds(events: ReadonlyArray<PlannerEvent>): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type !== "planner_review_started") continue;
    const id = event.planning_id || event.planning?.planningId;
    if (id) ids.add(id);
  }
  return ids;
}

/** Recovery can record an interrupted attempt after later turns. Sort by its
 * start time so history is replayed in conversation order. */
export function plannerTurnIds(events: ReadonlyArray<PlannerEvent>): string[] {
  const turns: Array<{ id: string; createdAt: number; index: number }> = [];
  const seen = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (!event.type || !PLANNER_TURN_EVENTS.has(event.type)) continue;
    if (event.type === "planning_failed" && event.planning?.roles && !event.planning.roles.planner) continue;
    const id = event.planning_id || event.planning?.planningId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    turns.push({ id, createdAt: event.planning?.createdAt ?? 0, index });
  }
  return turns.sort((a, b) => (a.createdAt - b.createdAt) || (a.index - b.index)).map(turn => turn.id);
}

/** Durable Planner revisions whose JSONL is replayed as conversation history.
 *
 * A live Planner transcript already renders the attempt it owns. Replaying
 * that attempt's growing JSONL at the same time duplicates its user turn,
 * thinking and tools. Fully committed turns stay in history, including during
 * a continuation. `savedPlannerId` may still name the last completed turn
 * until the backend announces the new revision, so only attempts that are not
 * committed yet are withheld from the replay.
 */
export function plannerHistoryIds(options: {
  events: ReadonlyArray<PlannerEvent>;
  savedPlannerId?: string;
  planning: boolean;
  live: boolean;
  continuation: boolean;
  backgroundReview: boolean;
  recoveredPlanningId?: string;
  routeType: string;
  representedIds?: ReadonlyArray<string>;
}): string[] {
  const { events, savedPlannerId, planning, live, continuation, backgroundReview,
    recoveredPlanningId, routeType } = options;
  // Recovery discovers the planning ID before the route is known. Mount the
  // durable activity poller now, rather than waiting for the finished graph.
  // A review turn belongs to an existing Planner conversation even while its
  // stage/recovery markers are still catching up, so it must keep prior turns.
  const reviewTurn = events.some(event => event.type === "planner_review_started");
  if ((!recoveredPlanningId && routeType !== "graph") ||
    (planning && !backgroundReview && !recoveredPlanningId && !continuation && !reviewTurn)) return [];
  const completed = plannerTurnIds(events);
  const committed = new Set(completed);
  const ids = savedPlannerId ? [...completed, savedPlannerId] : completed;
  // The live stream owns exactly the uncommitted attempt named by the snapshot.
  const streamingId = planning && live && savedPlannerId && !committed.has(savedPlannerId)
    ? savedPlannerId : "";
  const represented = options.representedIds ?? [];
  const seen = new Set<string>();
  return ids.filter(id => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (id === streamingId) return false;
    // Only suppress a durable turn while it is actively streaming. Once
    // planning stops, the JSONL is authoritative even if SSE was partial.
    // A continuation keeps earlier represented turns; only its new revision is live.
    if (!continuation && planning && live && (id === savedPlannerId || represented.includes(id))) {
      return false;
    }
    return true;
  });
}

/** Map each edited Planner turn to the attempt that replaced it.
 *
 * A replacement branch is durable before it commits a graph: it starts with
 * `planner_workspace_selected` and may end as `planner_turn_aborted`. Mapping
 * only `graph_revised` would cut a failed replacement (and all later turns)
 * out of the replayed conversation.
 */
export interface PlannerEdit {
  old_instruction?: string;
  nextPlanningId?: string;
  /** True when the edit replaced the conversation's opening goal. */
  firstTurn?: boolean;
  /** Planning IDs known from durable event goals to be abandoned by this edit. */
  abandonedPlanningIds?: string[];
  /** Pi timestamp of the abandoned user turn; replayed rows carry it too. */
  fromMessageTimestamp?: number;
  /** Position among equal-text user turns of the whole session tree. */
  fromOccurrence?: number;
}

export function plannerConversationEdits(events: ReadonlyArray<PlannerEvent>): PlannerEdit[] {
  return events.flatMap((event, index) => {
    if (event.type !== "planner_conversation_edited") return [];
    const next = events.slice(index + 1).find(item =>
      item.type === "graph_revised" || item.type === "planner_workspace_selected"
      || item.type === "planner_review_started" || item.type === "planner_turn_aborted"
      || item.type === "planning_failed");
    let abandonedPlanningIds: string[] | undefined;
    if (!event.first_turn && event.from_message_timestamp === undefined && event.old_instruction !== undefined) {
      const target = event.old_instruction.trim();
      let startIndex = -1;
      for (let i = index - 1; i >= 0; i -= 1) {
        const prior = events[i];
        if (prior.type && PLANNER_TURN_EVENTS.has(prior.type) && prior.planning?.goal?.trim() === target) {
          startIndex = i;
          break;
        }
      }
      if (startIndex >= 0) {
        const ids = new Set<string>();
        for (let i = startIndex; i < index; i += 1) {
          const prior = events[i];
          if (!prior.type || !PLANNER_TURN_EVENTS.has(prior.type)) continue;
          const id = prior.planning_id || prior.planning?.planningId;
          if (id) ids.add(id);
        }
        if (ids.size > 0) abandonedPlanningIds = [...ids];
      }
    }
    return [{ old_instruction: event.old_instruction,
      nextPlanningId: next?.planning_id || next?.planning?.planningId,
      ...(event.first_turn ? { firstTurn: true } : {}),
      ...(abandonedPlanningIds ? { abandonedPlanningIds } : {}),
      ...(event.from_message_timestamp !== undefined ? { fromMessageTimestamp: event.from_message_timestamp } : {}),
      ...(event.from_occurrence !== undefined ? { fromOccurrence: event.from_occurrence } : {}) }];
  });
}

interface PlannerSourceSegment { line: number; planningId: string }

function plannerSourceSegments(lines: readonly string[]): PlannerSourceSegment[] {
  const segments: PlannerSourceSegment[] = [];
  lines.forEach((line, index) => {
    if (!line.startsWith('{"type":"pi_n_planning_source"')) return;
    try {
      const marker = JSON.parse(line);
      if (marker.type === "pi_n_planning_source" && typeof marker.planningId === "string") {
        segments.push({ line: index, planningId: marker.planningId });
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
  if (!edits.some(edit => edit.old_instruction !== undefined || edit.firstTurn)) return output;
  const lines = output.split("\n");
  const removed = new Array<boolean>(lines.length).fill(false);
  const segments = plannerSourceSegments(lines);
  const rows = Array.from(plannerUserRows(lines, options.receipts), ({ line, segmentStart, timestamp, content }) => ({
    line, segmentStart, timestamp, text: stripPlannerContext(plannerContentText(content)),
  }));
  const complete = startsAtConversationBeginning(lines[0], options.firstPlanningId ?? options.planningIds?.[0]);
  const positions = new Map(options.planningIds?.map((id, index) => [id, index]));
  const end = lines.length - Number(lines.at(-1) === "");
  for (const edit of edits) {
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
      if (!removed[row.line]) removed.fill(true, row.line, resume);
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
