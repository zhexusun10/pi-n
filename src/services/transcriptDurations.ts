import type { PlanningSummary, Snapshot } from "../types";
import type { ConversationExecution } from "./conversationBranch";
import { runHasLiveWork } from "../lib/runPhase";
import { calculateExecutionDurationMs } from "./sessionMetrics";

function settledExecutionDurationMs(execution?: ConversationExecution) {
  if (execution?.completedAt == null || execution.historyEndOffset != null || execution.startedAt <= 0 ||
      execution.completedAt < execution.startedAt || execution.status === "running" || execution.status === "pending") return;
  const ms = calculateExecutionDurationMs(execution);
  return ms != null && Number.isFinite(ms) ? ms : undefined;
}

/** The footer owns just the current reply, not previous turns in its Pi session.
 * Pause and Continue split one reply into separate execution records, so count
 * every settled record of the displayed turn without the idle gap between them. */
export function executionTurnDurationMs(
  execution?: ConversationExecution,
  turnExecutions?: readonly ConversationExecution[],
) {
  if (settledExecutionDurationMs(execution) === undefined) return;
  const rows = turnExecutions?.some(item => item.id === execution!.id) ? turnExecutions : [execution!];
  let total = 0;
  let counted = false;
  for (const row of rows) {
    const ms = settledExecutionDurationMs(row);
    if (ms === undefined) continue;
    total += ms;
    counted = true;
  }
  return counted ? total : undefined;
}

export function plannerTurnDurationMs(turn?: PlanningSummary | null, turns?: readonly PlanningSummary[]) {
  if (!turn || turn.status === "running" || turn.status === "pending") return;
  const byId = new Map((turns ?? []).map(item => [item.planningId, item]));
  const seen = new Set<string>();
  let seconds = 0;
  for (let current: PlanningSummary | undefined = turn; current && !seen.has(current.planningId);
       current = current.continuedFrom ? byId.get(current.continuedFrom) : undefined) {
    seen.add(current.planningId);
    if (current.status === "running" || current.status === "pending") break;
    const own = current.totalPlanningDuration || current.roles?.planner?.durationSeconds;
    if (own != null && Number.isFinite(own) && own > 0) seconds += own;
  }
  return seconds > 0 ? seconds * 1000 : undefined;
}

/** Count the union of active intervals: parallel nodes share a wall clock,
 * and time waiting for a follow-up or approval is not execution time. */
export function graphExecutionDurationMs(state: Pick<Snapshot, "phase" | "executions" | "mergers" | "events">) {
  if ((state.phase !== "completed" && state.phase !== "followup") || runHasLiveWork(state.phase, state)) return;
  let revision = 0;
  for (let i = state.events.length - 1; i >= 0; i--) {
    if (state.events[i].type === "graph_revised" || state.events[i].type === "manual_graph_revised") {
      revision = state.events[i].timestamp;
      break;
    }
  }
  const attempts = [...state.executions, ...(state.mergers ?? [])].sort((a, b) => a.startedAt - b.startedAt);
  let end = revision, elapsed = 0;
  for (const { startedAt, completedAt } of attempts) {
    if (!startedAt || startedAt < 0 || !completedAt || completedAt <= startedAt || completedAt <= end) continue;
    // An unaffected node can remain running across a manual revision.
    elapsed += completedAt - Math.max(startedAt, end);
    end = completedAt;
  }
  if (elapsed >= 5_000) return elapsed;
}
