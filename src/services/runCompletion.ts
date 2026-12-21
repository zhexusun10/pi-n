import type { Snapshot } from "../types";
import { plannerBranch, plannerLogEnd, type PlannerBranch } from "../lib/plannerHistory";
import { runHasLiveWork } from "../lib/runPhase";

export function isCompletionNotificationPhase(phase: string, snapshot?: Pick<Snapshot, "planType" | "config"> | null): boolean {
  return phase === "completed" || phase === "followup" ||
    (phase === "awaiting_approval" && snapshot?.planType !== "serial" && !snapshot?.config?.autoApprove);
}

type CompletionSource = { kind: "planning"; planningId: string } | { kind: "execution"; executionId: string };
export interface RunCompletionEvidence { key: string; sequence: number; source?: CompletionSource }

/** A settled phase alone is not a new result. Use the terminal event identity,
 * not sidebar activity, output bytes, or unrelated edits such as renames. */
export function runCompletionEvidence(snapshot: Snapshot, branch?: PlannerBranch): RunCompletionEvidence | undefined {
  if (!isCompletionNotificationPhase(snapshot.phase, snapshot) || runHasLiveWork(snapshot.phase, snapshot)) return;
  const approval = snapshot.phase === "awaiting_approval";
  const superseded = new Set(snapshot.supersededExecutionIds);
  // Write-back can close a turn after the answer was committed. It owns the
  // notification key, while the preceding successful agent owns its text.
  let settlement: RunCompletionEvidence | undefined;
  for (let i = snapshot.events.length - 1; i >= 0; i--) {
    const event = snapshot.events[i];
    const evidence = (source?: CompletionSource): RunCompletionEvidence => ({
      key: settlement?.key ?? `event:${event.sequence}`, sequence: settlement?.sequence ?? event.sequence, source,
    });
    switch (event.type) {
      case "created":
      case "graph_revised":
      case "planner_review_finished":
        if (event.planning?.status === "success") {
          // Recovery may append a terminal event after an edit. Only a
          // complete, active attempt can still own a finished reply.
          const planningId = event.planning_id || event.planning.planningId;
          branch ??= plannerBranch(snapshot.events);
          if (plannerLogEnd(branch, planningId) !== undefined) continue;
          return evidence({ kind: "planning", planningId });
        }
        if (event.planning?.status === "failed") return settlement;
        break;
      case "planning_failed":
      case "planner_turn_aborted":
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
  // A lightweight projection may describe an execution without its terminal
  // event. Its durable identity/status still provides a stable watermark.
  const sequence = snapshot.events.at(-1)?.sequence ?? 0;
  if (approval) return snapshot.planning?.status === "success" ? { key: `plan:${snapshot.planning.planningId}`, sequence } : undefined;
  const terminal = [...snapshot.executions, ...(snapshot.mergers ?? [])]
    .filter(execution => execution.completedAt != null && !superseded.has(execution.id))
    .reduce<typeof snapshot.executions[number] | undefined>((latest, item) =>
      !latest || item.completedAt! >= latest.completedAt! ? item : latest, undefined);
  return terminal?.status === "completed" ? { key: `execution:${terminal.id}`, sequence } : undefined;
}
