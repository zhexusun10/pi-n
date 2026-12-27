import type { PlannerCut, PlannerPrefix, Snapshot } from "../types";

export type PlannerEvent = {
  type?: string;
  planning_id?: string;
  sequence?: number;
  timestamp?: number;
  instruction?: string;
  planner_cut?: PlannerCut;
  old_instruction?: string;
  first_turn?: boolean;
  from_message_timestamp?: number;
  from_occurrence?: number;
  planning?: { planningId?: string; createdAt?: number; goal?: string; continuedFrom?: string; roles?: Record<string, unknown> | null } | null;
};

/** Planner attempts whose durable output belongs to the Run conversation.
 *
 * Session metrics reuse this set and add progress events, because they also
 * time a turn before it reaches one of these settled/committed records. */
export const PLANNER_TURN_EVENTS: ReadonlySet<string> = new Set([
  "created", "graph_revised", "planner_review_started", "planner_review_finished", "planner_turn_aborted", "planning_failed",
]);

/** A progress marker or a queued input can name an attempt before its
 * terminal summary. A late receipt never starts a replacement. */
function plannerAttemptId(event: PlannerEvent) {
  if (!event.type || !(PLANNER_TURN_EVENTS.has(event.type) || event.type === "planning_started" ||
      event.type === "planner_workspace_selected" || event.type === "planner_turn_progress" ||
      event.type === "planner_steer_submitted")) return;
  return event.planning_id || event.planning?.planningId;
}

type Attempt = {
  id: string; index: number; sequence?: number; timestamp?: number; createdAt?: number;
  goal?: string; review?: boolean; opening?: boolean; continuation?: boolean; committed?: boolean; hasLog?: boolean;
  replacementIndex?: number;
};

export function reviewPlanningIds(events: readonly PlannerEvent[], branch = plannerBranch(events)) {
  return new Set([...branch.attempts.values()].filter(item => item.review).map(item => item.id));
}

/** Recovery can append an older aborted attempt. Only presentation uses
 * its creation time; edits bind to first appearance in the Run. */
export function plannerTurnIds(events: readonly PlannerEvent[], branch = plannerBranch(events)) {
  return [...branch.attempts.values()].filter(item => item.committed)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(item => item.id);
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
  const branch = options.branch ?? plannerBranch(events);
  const reviewTurn = [...branch.attempts.values()].some(item => item.review && !branch.removedPlanningIds.has(item.id));
  if ((!recoveredPlanningId && routeType !== "graph") ||
    (planning && !backgroundReview && !recoveredPlanningId && !continuation && !reviewTurn)) return [];
  const { removedPlanningIds } = branch;
  const completed = plannerTurnIds(events, branch);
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
  cut: PlannerCut;
  nextPlanningId?: string;
}

export interface PlannerBranch {
  readonly projected?: boolean;
  readonly edits: readonly PlannerEdit[];
  readonly attempts: ReadonlyMap<string, Readonly<Attempt>>;
  readonly removedPlanningIds: ReadonlySet<string>;
  readonly removedInputSequences: ReadonlySet<number>;
  /** Zero can also be a certified boundary. Keep unavailable distinct. */
  readonly prefixes: ReadonlyMap<string, PlannerPrefix & { end_offset: number; unavailable: boolean }>;
  readonly replacements: ReadonlyMap<string, { instruction: string; sequence?: number }>;
}

export function plannerInputActive(branch: PlannerBranch, event: PlannerEvent) {
  if (event.sequence !== undefined && branch.removedInputSequences.has(event.sequence)) return false;
  // Exact sequence decisions include late submissions reusing retired labels.
  if (branch.projected && event.sequence !== undefined) return true;
  return !event.planning_id || !branch.removedPlanningIds.has(event.planning_id);
}

/** Only an uncut log (or the original trace) has no upper bound. A cut
 * without a cursor certifies no bytes, even if its receipt is known. */
export function plannerLogEnd(branch: PlannerBranch | undefined, id: string): number | undefined {
  if (branch?.removedPlanningIds.has(id)) return 0;
  return branch?.prefixes.get(id)?.end_offset;
}

export function completePlannerAnswer(branch: PlannerBranch, id: string) {
  return plannerLogEnd(branch, id) === undefined;
}

function emptyBranch(edits: readonly PlannerEdit[], facts?: Snapshot["plannerHistory"]) {
  return {
    edits, projected: !!facts, removedPlanningIds: new Set(facts?.removedPlanningIds),
    removedInputSequences: new Set(facts?.removedInputSequences),
    prefixes: new Map<string, PlannerPrefix & { end_offset: number; unavailable: boolean }>(),
    replacements: new Map<string, { instruction: string; sequence?: number }>(),
    attempts: new Map<string, Attempt>(),
  };
}

type Branch = ReturnType<typeof emptyBranch>;

/** Standalone event arrays carry explicit cuts. A later cut cannot reopen discarded bytes. */
function applyCut(branch: Branch, cut: PlannerCut) {
  for (const id of cut.removed_planning_ids) {
    branch.removedPlanningIds.add(id);
    branch.prefixes.delete(id);
    const sequence = branch.replacements.get(id)?.sequence;
    if (sequence !== undefined) branch.removedInputSequences.add(sequence);
    branch.replacements.delete(id);
  }
  for (const sequence of cut.removed_input_sequences) branch.removedInputSequences.add(sequence);
  const prefix = cut.prefix;
  if (!prefix || branch.removedPlanningIds.has(prefix.planning_id)) return;
  const previous = branch.prefixes.get(prefix.planning_id);
  const end = prefix.end_offset;
  const unavailable = end === undefined || !Number.isSafeInteger(end) || end < 0;
  if (!previous || unavailable || end < previous.end_offset) {
    branch.prefixes.set(prefix.planning_id, { ...prefix, end_offset: unavailable ? 0 : end, unavailable });
  }
}

export function plannerBranchFromEdits(edits: readonly PlannerEdit[]): PlannerBranch {
  const branch = emptyBranch(edits);
  for (const { cut } of edits) applyCut(branch, cut);
  return branch;
}

/** Only a reserved attempt can claim the edited input. A different attempt
 * may appear first, for example when recovery appends a late summary. */
export function plannerBranch(source: readonly PlannerEvent[] | Pick<Snapshot, "events" | "plannerHistory">): PlannerBranch {
  const events = "events" in source ? source.events : source;
  const facts = "events" in source ? source.plannerHistory : undefined;
  const edits: PlannerEdit[] = [];
  const branch = emptyBranch(edits, facts);
  const replacements = new Map(facts?.replacements.map(row => [row.sequence, row.planningId]));
  const bound = new Map<string, number>();
  for (const prefix of facts?.prefixes ?? []) {
    branch.prefixes.set(prefix.planning_id, {
      ...prefix, end_offset: prefix.end_offset ?? 0, unavailable: prefix.end_offset === undefined,
    });
  }
  let pending: { index: number; id: string } | undefined;
  let opening: number | undefined;
  for (const [index, event] of events.entries()) {
    if (event.type === "planner_conversation_edited") {
      if (!event.planner_cut?.replacement?.planning_id || !event.planner_cut.replacement.request_id) {
        throw new Error("Unsupported Planner edit: missing branch cut or replacement");
      }
      const edit: PlannerEdit = { cut: event.planner_cut };
      if (event.first_turn) opening = index;
      if (facts) {
        const id = event.sequence === undefined ? undefined : replacements.get(event.sequence);
        if (id) {
          if (id !== edit.cut.replacement.planning_id) throw new Error("Inconsistent Planner replacement");
          edit.nextPlanningId = id;
          bound.set(id, index);
        }
      } else {
        applyCut(branch, event.planner_cut);
      }
      edits.push(edit);
      if (!facts) pending = { index, id: edit.cut.replacement.planning_id };
      continue;
    }
    // A new message after a failed initial attempt also starts with
    // planning_started. It cannot take ownership of the original prompt.
    if (event.type === "planning_started" || event.type === "created") opening ??= index;
    const id = plannerAttemptId(event);
    if (!id) continue;
    const { type, planning } = event;
    const review = type === "planner_review_started" || type === "planner_review_finished";
    let attempt = branch.attempts.get(id);
    if (!attempt) {
      attempt = { id, index, sequence: event.sequence, timestamp: event.timestamp };
      branch.attempts.set(id, attempt);
      const replacement = facts ? bound.get(id) :
        pending?.id === id && !review && !branch.removedPlanningIds.has(id) &&
        plannerInputActive(branch, events[pending.index]) ? pending.index : undefined;
      if (replacement !== undefined) {
        if (!facts) edits.at(-1)!.nextPlanningId = id;
        const { instruction, sequence } = events[replacement];
        if (instruction !== undefined) {
          attempt.replacementIndex = replacement;
          attempt.goal = instruction;
          branch.replacements.set(id, { instruction, sequence });
        }
      }
      if (pending?.id === id) pending = undefined;
    }
    if (review) attempt.review = true;
    if ((attempt.replacementIndex ?? index) === opening) attempt.opening = true;
    if (type && PLANNER_TURN_EVENTS.has(type) &&
        !(type === "planning_failed" && planning?.roles && !planning.roles.planner)) attempt.committed = true;
    if (planning && (!planning.planningId || planning.planningId === id)) {
      attempt.goal ??= planning.goal;
      if (planning.continuedFrom !== undefined) attempt.continuation = true;
      attempt.createdAt ??= planning.createdAt;
      if (planning.roles?.planner) attempt.hasLog = true;
    }
  }
  for (const [id, { sequence }] of branch.replacements) {
    if (!plannerInputActive(branch, { planning_id: id, sequence })) branch.replacements.delete(id);
  }
  return branch;
}
