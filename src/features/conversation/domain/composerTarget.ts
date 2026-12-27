import type { Execution, Snapshot } from "../../../types";
import type { ExecutionQueue, PlannerQueue, QueueOwner } from "../../../services/composerDrafts";
import { captureDecision } from "../../../lib/runCapabilities";

/** The viewed conversation decides the action, not the state at dispatch.
 * A continuation names a failed attempt but does not own its live queue. */
export type ComposerDestination =
  | { kind: "starting"; target: { runId: string } }
  | { kind: "revision"; target: { runId: string } }
  | { kind: "planner"; target: PlannerQueue }
  | { kind: "intervene"; target: { runId: string; node: string }; previousId?: string }
  | { kind: "steer"; target: ExecutionQueue; role: "task" | "merger" }
  | { kind: "continue"; target: ExecutionQueue };

/** null blocks an unresolved live target; undefined means idle or new. */
export function liveQueue(destination?: ComposerDestination | null): QueueOwner | null | undefined {
  if (destination === null || destination?.kind === "starting") return null;
  if (destination?.kind === "steer" || destination?.kind === "planner") return destination.target;
}

export function plannerDestination(runId: string, queue?: PlannerQueue | null): ComposerDestination | null {
  if (queue === null || runId.startsWith("pending-")) return null;
  return queue ? { kind: "planner", target: queue } : { kind: "revision", target: { runId } };
}

// Use the attempt projected in the pane, not another search by wire name:
// tasks can be called "planner", "merger" or even "merge:<node>".
export function executionDestination(state: Snapshot, stopped: ReadonlySet<string>, role: "task" | "merger",
  node: string | undefined, attempt: Execution | undefined): ComposerDestination | null {
  const { runId } = state;
  // Direct can be promoted before its task exists. Keep its Run-scoped
  // startup rejection distinct from a new conversation or a revision.
  if (!node && role === "task") return { kind: "starting", target: { runId } };
  if (!node || !runId || runId.startsWith("pending-") || (attempt && attempt.node !== node)) return null;
  if (role === "task" && attempt?.status !== "running") {
    return state.nodes[node]?.status === "running" ? null :
      { kind: "intervene", target: { runId, node }, previousId: attempt?.id };
  }
  if (!attempt?.id || state.supersededExecutionIds?.includes(attempt.id)) return null;
  const target = { runId, node, executionId: attempt.id };
  if (role === "merger" && attempt.status === "failed") return { kind: "continue", target };
  if (attempt.status !== "running" || attempt.completedAt != null || stopped.has(attempt.id)) return null;
  return { kind: "steer", role, target };
}

/** Keep the authorization separate from the queue fields sent on the wire.
 * Capture it from the unfiltered snapshot, before a later Pause can arrive. */
export function conversationCursor(state: Snapshot, destination: ComposerDestination | null, generation = 0) {
  const source = captureDecision(state, generation);
  return { runId: state.runId, generation, destination, source, recoverySequence: source?.version,
    resume: !!source && state.paused && state.capabilities?.resume.allowed === true };
}
export type ConversationCursor = ReturnType<typeof conversationCursor>;
