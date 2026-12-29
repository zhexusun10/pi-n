import type { Execution, Snapshot } from "../../../types";
import type { AttachmentTarget, ExecutionQueue, PlannerQueue, QueueOwner } from "../../../services/composerDrafts";
import { captureDecision } from "../../../lib/runCapabilities";
import { canResumeAfterIntervention } from "./nodeRecovery";

/** The viewed conversation decides the action, not the state at dispatch.
 * A continuation names a failed attempt but does not own its live queue. */
export type ComposerDestination =
  | { kind: "starting"; target: { runId: string } }
  | { kind: "revision"; target: { runId: string } }
  | { kind: "planner"; target: PlannerQueue }
  | { kind: "intervene"; target: { runId: string; node: string; branchSequence?: number }; previousId?: string }
  | { kind: "steer"; target: ExecutionQueue; role: "task" | "merger" }
  | { kind: "continue"; target: ExecutionQueue };

export function mergerExecutionId(destination?: ComposerDestination | null) {
  if (destination?.kind === "continue" || (destination?.kind === "steer" && destination.role === "merger")) {
    return destination.target.executionId;
  }
}

export function attachmentTarget(destination?: ComposerDestination | null): AttachmentTarget {
  const mergerId = mergerExecutionId(destination);
  if (mergerId !== undefined) return { mergerId };
  if (destination?.kind === "intervene" || destination?.kind === "steer") return { node: destination.target.node };
  return {};
}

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
export function executionDestination(state: Snapshot, role: "task" | "merger",
  node: string | undefined, attempt: Execution | undefined): ComposerDestination | null {
  const { runId } = state;
  // Direct can be promoted before its task exists. Keep its Run-scoped
  // startup rejection distinct from a new conversation or a revision.
  if (!node && role === "task") return { kind: "starting", target: { runId } };
  if (!node || !runId || runId.startsWith("pending-") || (attempt && attempt.node !== node) ||
      (role === "merger") !== !!attempt?.mergerTarget) return null;
  // Execution routes and passive node input are separate. A draining writer
  // must not silently turn into a new intervention.
  if (role === "task" && !attempt?.composer && Object.hasOwn(state.nodes, node) && state.nodes[node].intervention) {
    // Freeze the displayed branch before a file conversion or a saved Pi
    // handshake. The latest attempt is not a live execution selector.
    const branchSequence = state.planType === "serial" ? captureDecision(state, 0)?.version : undefined;
    if (state.planType === "serial" && !branchSequence) return null;
    return { kind: "intervene", target: { runId, node, ...(branchSequence && { branchSequence }) }, previousId: attempt?.id };
  }
  if (!attempt?.id || state.supersededExecutionIds?.includes(attempt.id)) return null;
  const target = { runId, node, executionId: attempt.id };
  if (role === "merger" && attempt.composer === "continue") return { kind: "continue", target };
  if (attempt.composer !== "steer") return null;
  return { kind: "steer", role, target };
}

/** Keep the authorization separate from the queue fields sent on the wire.
 * Capture it from the unfiltered snapshot, before a later Pause can arrive. */
export function conversationCursor(state: Snapshot, destination: ComposerDestination | null, generation = 0) {
  const source = captureDecision(state, generation);
  return { runId: state.runId, generation, destination, source, recoverySequence: source?.version,
    resume: canResumeAfterIntervention(state) };
}
export type ConversationCursor = ReturnType<typeof conversationCursor>;
