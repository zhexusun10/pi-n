import type { PlanMode, PlanStreamEvent, PlanningSummary, Snapshot } from "../../../types";
import { admitPlanner, type PlannerAdmission } from "../../../lib/plannerAdmission";
import { appendPlannerError, type PlannerStreamState } from "../../../services/plannerStream";
import { isPlannerStop } from "../../../services/planningRecovery";
import { createPlannerTurn } from "../domain/plannerTurn";

type StreamUpdate = (previous: PlannerStreamState) => PlannerStreamState;
interface PlannerEventTarget {
  current(): boolean;
  deleted(runId: string): boolean;
  canPreview(): boolean;
  confirm(runId: string, repository?: string): void;
  attemptAdmitted(runId: string, planningId: string): void;
  started(runId: string, foreground: boolean): void;
  setRoute(mode: PlanMode): void;
  updateStream(update: StreamUpdate): void;
  queueStream(update: StreamUpdate): void;
  preview(update: (previous: Snapshot) => Snapshot): void;
  complete(snapshot: Snapshot, foreground: boolean, completedPlanningId?: string): void;
  fail(summary?: PlanningSummary, planningId?: string): void;
}

/** One handler per request. Identity and durable completion survive navigation;
 * only the current owner can change the visible conversation or its preview. */
export function createPlannerEventHandler(target: PlannerEventTarget, revisionId?: string) {
  const turn = createPlannerTurn();
  let owner: PlannerAdmission = { runId: revisionId };
  let closed = false;
  return (event: PlanStreamEvent) => {
    if (closed) return;
    const previous = owner;
    if (event.type === "run_started" || event.type === "complete" || event.type === "error") {
      // Fence late output even if a start or terminal identity is rejected.
      closed = true;
      // The displayed snapshot may be a read *after* the completed operation.
      owner = admitPlanner(owner, event.type, event.type === "complete"
        ? { runId: event.snapshot?.runId, planningId: event.completedPlanningId } : event);
      closed = event.type !== "run_started";
    }
    if (owner.runId && target.deleted(owner.runId)) {
      closed = true;
      return;
    }
    if (event.type === "run_started") {
      if (previous.started === owner.started) return;
      if (!previous.started) {
        target.confirm(event.runId);
        target.started(event.runId, target.current());
      }
      // A Run-only receipt can later acquire a live attempt. Detached
      // admissions still own their optimistic message and any pending Stop.
      if (event.planningId) target.attemptAdmitted(event.runId, event.planningId);
      if (event.planningId && target.current()) {
        target.updateStream(prev => ({ ...prev, runId: event.runId, planningId: event.planningId }));
      }
      return;
    }
    if (event.type === "complete") {
      if (!owner.started) target.confirm(event.snapshot.runId, event.snapshot.config?.repository);
      target.complete(event.snapshot, target.current(), owner.planningId);
      return;
    }
    if (!target.current()) return;
    switch (event.type) {
      case "error": {
        const message = event.error;
        if (message && !isPlannerStop(message)) target.updateStream(prev => appendPlannerError(prev, message));
        target.fail(event.summary, event.planningId);
        break;
      }
      case "planning_recovery":
        owner = admitPlanner(owner, event.type, event);
        target.updateStream(prev => ({ ...prev, recoveringPlanningId: event.planningId }));
        break;
      case "route_decision":
        if (event.planType) target.setRoute(event.planType);
        if (event.planType === "graph") target.updateStream(prev => ({ ...prev, stage: "planning" }));
        break;
      case "planner":
      case "graph_preview": {
        const effects = turn(event, target.canPreview());
        if (effects.preview) target.preview(effects.preview);
        if (effects.stream) {
          if (effects.immediate) target.updateStream(effects.stream);
          else target.queueStream(effects.stream);
        }
        break;
      }
    }
  };
}
