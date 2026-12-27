import type { Snapshot, WireSnapshot } from "../types";
import { validateRunSnapshot } from "./snapshotDelta";

type Notification = NonNullable<WireSnapshot["turnOutcome"]["notification"]>;
export type RunCompletionEvidence = Notification & { key: string };

/** The model chooses both the terminal key and the (possibly earlier) reply.
 * Never infer either from a phase, event tail, log timestamp or local preview. */
export function runCompletionEvidence(snapshot: Snapshot): RunCompletionEvidence | undefined {
  if (!snapshot.turnOutcome?.notification) return;
  try {
    validateRunSnapshot(snapshot);
  } catch {
    return;
  }
  const { sequence, source } = snapshot.turnOutcome.notification;
  // Retained windows are for rendering history, never for reading a full tail.
  if (source?.kind === "planning" && snapshot.plannerHistory?.prefixes.some(p => p.planning_id === source.planningId)) return;
  if (source?.kind === "execution" && snapshot.executionHistory?.prefixes.some(p => p.executionId === source.executionId)) return;
  return { key: `event:${sequence}`, sequence, source };
}

export function sameCompletion(a?: RunCompletionEvidence, b?: RunCompletionEvidence) {
  if (a === b) return true;
  if (!a || !b || a.sequence !== b.sequence) return false;
  const left = a.source, right = b.source;
  if (left?.kind === "planning") return right?.kind === "planning" && left.planningId === right.planningId;
  if (left?.kind === "execution") return right?.kind === "execution" && left.executionId === right.executionId;
  return !right;
}
