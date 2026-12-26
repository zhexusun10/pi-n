import type { Snapshot } from "../types";
import { completePlannerAnswer, plannerBranch, type PlannerBranch } from "../lib/plannerHistory";
import { inactiveConversationExecutions, runHasLiveWork } from "../lib/runPhase";

export function isCompletionNotificationPhase(phase: string, snapshot?: Pick<Snapshot, "planType" | "config"> | null): boolean {
  return phase === "completed" || phase === "followup" ||
    (phase === "awaiting_approval" && snapshot?.planType !== "serial" && !snapshot?.config?.autoApprove);
}

type CompletionSource = { kind: "planning"; planningId: string } | { kind: "execution"; executionId: string };
export interface RunCompletionEvidence { key: string; sequence: number; source?: CompletionSource }

/** A settled phase alone is not a new result. Use the terminal event identity,
 * not sidebar activity, output bytes, or unrelated edits such as renames. */
export function runCompletionEvidence(snapshot: Snapshot, branch?: PlannerBranch): RunCompletionEvidence | undefined {
  const outcome = snapshot.turnOutcome;
  if (Object.hasOwn(snapshot, "turnOutcome")) {
    // An optimistic transition revokes the decision until the next read.
    if (!outcome?.sequence || (outcome.status !== "completed" && outcome.status !== "awaiting_approval")) return;
  } else if (!isCompletionNotificationPhase(snapshot.phase, snapshot) ||
      runHasLiveWork(snapshot.phase, snapshot) || snapshot.reviewState?.blocksCompletion) return;
  const approval = outcome ? outcome.status === "awaiting_approval" : snapshot.phase === "awaiting_approval";
  const superseded = inactiveConversationExecutions(snapshot);
  // Write-back can close a turn after the answer was committed. It owns the
  // notification key, while the preceding successful agent owns its text.
  let settlement: RunCompletionEvidence | undefined;
  for (let i = snapshot.events.length - 1; i >= 0; i--) {
    const event = snapshot.events[i];
    if (outcome?.sequence && event.sequence > outcome.sequence) {
      if (event.type === "planner_conversation_edited") return;
      continue;
    }
    const evidence = (source?: CompletionSource): RunCompletionEvidence => {
      const sequence = outcome?.sequence ?? settlement?.sequence ?? event.sequence;
      return { key: `event:${sequence}`, sequence, source };
    };
    switch (event.type) {
      case "created":
      case "graph_revised":
      case "planner_review_finished":
      case "planning_failed":
      case "planner_turn_aborted": {
        const planningId = event.planning_id || event.planning?.planningId;
        // A recovered terminal event can arrive after a cut. Neither success
        // nor failure from a retired attempt can supersede the new answer.
        if (planningId && !completePlannerAnswer(branch ??= plannerBranch(snapshot), planningId)) continue;
        if (event.type === "planning_failed" || event.type === "planner_turn_aborted" ||
            event.planning?.status === "failed") return settlement;
        if (planningId && event.planning?.status === "success") return evidence({ kind: "planning", planningId });
        break;
      }
      case "planner_conversation_edited":
        return settlement;
      case "finished":
      case "merger_finished":
        if (!approval && !superseded.has(event.execution_id ?? "")) {
          return evidence(event.execution_id ? { kind: "execution", executionId: event.execution_id } : undefined);
        }
        break;
      case "failed":
      case "merger_failed":
        if (!approval && !superseded.has(event.execution_id ?? "")) return settlement;
        break;
      case "publication_completed":
      case "result_execution_finished":
        if (!approval) settlement ??= evidence();
        break;
      case "publication_failed":
      case "result_execution_failed":
        if (!approval) return settlement;
        break;
    }
  }
  if (settlement) return settlement;
  if (outcome) return;
  // A lightweight projection may describe an execution without its terminal
  // event. Its durable identity/status still provides a stable watermark.
  const sequence = snapshot.events.at(-1)?.sequence ?? 0;
  if (approval) {
    const id = snapshot.planning?.planningId;
    return id && snapshot.planning?.status === "success" && completePlannerAnswer(branch ?? plannerBranch(snapshot), id)
      ? { key: `plan:${id}`, sequence } : undefined;
  }
  const terminal = [...snapshot.executions, ...(snapshot.mergers ?? [])]
    .filter(execution => execution.completedAt != null && !superseded.has(execution.id))
    .reduce<typeof snapshot.executions[number] | undefined>((latest, item) =>
      !latest || item.completedAt! >= latest.completedAt! ? item : latest, undefined);
  return terminal?.status === "completed" ? { key: `execution:${terminal.id}`, sequence } : undefined;
}
