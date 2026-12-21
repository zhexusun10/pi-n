import type { PlannerCut, PlannerPrefix } from "../types";

export type PlannerEvent = {
  type?: string;
  planning_id?: string;
  sequence?: number;
  instruction?: string;
  planner_cut?: PlannerCut;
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
  branch?: PlannerBranch;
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
  const { removedPlanningIds } = options.branch ?? plannerBranch(events);
  const completed = plannerTurnIds(events);
  const committed = new Set(completed);
  const ids = savedPlannerId ? [...completed, savedPlannerId] : completed;
  // The live stream owns exactly the uncommitted attempt named by the snapshot.
  const streamingId = planning && live && savedPlannerId && !committed.has(savedPlannerId)
    ? savedPlannerId : "";
  const represented = options.representedIds ?? [];
  const seen = new Set<string>();
  return ids.filter(id => {
    if (seen.has(id) || removedPlanningIds.has(id)) return false;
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
  cut?: PlannerCut;
  /** True when the edit replaced the conversation's opening goal. */
  firstTurn?: boolean;
  /** Planning IDs known from durable event goals to be abandoned by this edit. */
  abandonedPlanningIds?: string[];
  /** Pi timestamp of the abandoned user turn; replayed rows carry it too. */
  fromMessageTimestamp?: number;
  /** Position among equal-text user turns of the whole session tree. */
  fromOccurrence?: number;
}

export interface PlannerBranch {
  edits: PlannerEdit[];
  removedPlanningIds: Set<string>;
  removedInputSequences: Set<number>;
  /** Effective bounds, not the original cut records in edits. Zero can also
   * be a certified boundary, so retain whether the prefix is unavailable. */
  prefixes: Map<string, PlannerPrefix & { end_offset: number; unavailable: boolean }>;
  replacements: Map<string, { instruction: string; sequence?: number }>;
}

/** Only an uncut log (or the original trace) has no upper bound. A cut
 * without a cursor certifies no bytes, even if its receipt is known. */
export function plannerLogEnd(branch: PlannerBranch | undefined, id: string): number | undefined {
  if (branch?.removedPlanningIds.has(id)) return 0;
  return branch?.prefixes.get(id)?.end_offset;
}

/** Only Runs predating recorded cuts need row-level reconstruction. */
export function plannerReplayEdits(branch?: PlannerBranch): PlannerEdit[] {
  return branch?.edits.filter(edit => !edit.cut) ?? [];
}

/** Apply durable deltas in event order. As in the Run, a later edit may
 * shorten a prefix but can never re-authorize a discarded suffix. */
export function plannerBranchFromEdits(edits: PlannerEdit[]): PlannerBranch {
  const branch: PlannerBranch = {
    edits, removedPlanningIds: new Set(), removedInputSequences: new Set(), prefixes: new Map(), replacements: new Map(),
  };
  for (const { cut } of edits) {
    if (!cut) continue;
    for (const id of cut.removed_planning_ids) {
      branch.removedPlanningIds.add(id);
      branch.prefixes.delete(id);
    }
    for (const sequence of cut.removed_input_sequences) branch.removedInputSequences.add(sequence);
    const prefix = cut.prefix;
    if (!prefix || branch.removedPlanningIds.has(prefix.planning_id)) continue;
    const previous = branch.prefixes.get(prefix.planning_id);
    const end = prefix.end_offset;
    const unavailable = end === undefined || !Number.isSafeInteger(end) || end < 0;
    if (!previous || unavailable || end < previous.end_offset) {
      branch.prefixes.set(prefix.planning_id, { ...prefix, end_offset: unavailable ? 0 : end, unavailable });
    }
  }
  return branch;
}

function isAttempt(event: PlannerEvent) {
  return event.type === "planner_workspace_selected" || !!event.type && PLANNER_TURN_EVENTS.has(event.type);
}

// Only pre-cut Runs need this best-effort reconstruction. A submission can
// predate the graph commit that names its attempt. Never apply a text match
// to a modern edit, even if its delta happens to be empty.
function legacyEdit(events: readonly PlannerEvent[], index: number, edit: PlannerEdit, branch: PlannerBranch) {
  const target = edit.old_instruction?.trim();
  let start = edit.firstTurn ? 0 : -1;
  let source: string | undefined;
  if (start < 0 && target !== undefined) {
    for (let i = index - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type === "planner_steer_submitted" && e.instruction?.trim() === target) {
        start = i;
        break;
      }
      if (isAttempt(e) && e.planning?.goal?.trim() === target) {
        source = e.planning_id || e.planning.planningId;
        start = i;
        break;
      }
    }
  }
  if (start < 0) return;
  const ids = new Set<string>();
  for (let i = start; i < index; i++) {
    const e = events[i];
    const id = e.planning_id || e.planning?.planningId;
    if (id && isAttempt(e) && (edit.firstTurn || source)) ids.add(id);
  }
  for (let i = 0; i < index; i++) {
    const e = events[i];
    if (e.sequence !== undefined && (e.type === "planner_steer_submitted" || e.type === "planner_conversation_edited")
      && (i >= start || (e.planning_id && ids.has(e.planning_id)))) branch.removedInputSequences.add(e.sequence);
  }
  // A Pi timestamp identifies an individual row more precisely than a goal.
  if (edit.firstTurn) for (const id of ids) branch.removedPlanningIds.add(id);
  else if (edit.fromMessageTimestamp === undefined && ids.size) edit.abandonedPlanningIds = [...ids];
}

/** Fold the event log once per snapshot. Request status never changes which
 * branch a request belongs to. Raw trace and metrics retain every attempt. */
export function plannerBranch(events: readonly PlannerEvent[]): PlannerBranch {
  const markers: { edit: PlannerEdit; index: number }[] = [];
  let nextPlanningId: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (isAttempt(e)) nextPlanningId = e.planning_id || e.planning?.planningId;
    if (e.type !== "planner_conversation_edited") continue;
    const edit: PlannerEdit = { old_instruction: e.old_instruction, nextPlanningId };
    if (e.first_turn) edit.firstTurn = true;
    if (e.from_message_timestamp !== undefined) edit.fromMessageTimestamp = e.from_message_timestamp;
    if (e.from_occurrence !== undefined) edit.fromOccurrence = e.from_occurrence;
    if (e.planner_cut) edit.cut = e.planner_cut;
    markers.push({ edit, index: i });
  }
  const branch = plannerBranchFromEdits(markers.map(marker => marker.edit).reverse());
  let resume: string | undefined;
  for (const { edit, index } of markers) {
    const id = edit.nextPlanningId;
    if (id && !branch.removedPlanningIds.has(id)) resume = id;
    if (!edit.cut) {
      // A subsequent cut can retire this edit's replacement. Its successor
      // is still outside the window where the legacy text rule may apply.
      edit.nextPlanningId = resume;
      legacyEdit(events, index, edit, branch);
    }
    const { instruction, sequence } = events[index];
    if (!id || instruction === undefined || branch.replacements.has(id) || branch.removedPlanningIds.has(id) ||
        (sequence !== undefined && branch.removedInputSequences.has(sequence))) continue;
    branch.replacements.set(id, { instruction, sequence });
  }
  return branch;
}
