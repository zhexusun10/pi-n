import type { OpeningOptions } from "../../conversation/application/openingLifecycle";
import type { ChatMessage, Config } from "../../../types";
import type { Decision } from "../../../lib/runCapabilities";
import type { WorkbenchSessionRef } from "../../../services/apiContract.generated";
import { ownsOpening } from "../../conversation/application/workbenchRefs";
import type { ApiRequest } from "../../../services/apiTypes";

// The caller chooses an owner when the user acts. A later view or graph
// projection cannot turn a new conversation into a revision or vice versa.
export type PlannerTarget =
  | { kind: "new"; mode: "graph"; workbench?: WorkbenchSessionRef }
  | { kind: "revision"; runId: string }
  | { kind: "continue"; runId: string; planningId: string }
  | { kind: "replacement"; runId: string; editSequence: number };

export interface PlannerLaunch {
  goal: string;
  target: PlannerTarget;
  source?: Decision;
  options: OpeningOptions;
  editedMessage?: ChatMessage;
}

export type StartPlanner = (launch: PlannerLaunch) => { accepted: boolean; completion: Promise<boolean> };

/** A continuation reopens a retained turn and a replacement claims a saved
 * edit. Neither may post the images in a local preview a second time. */
export function plannerRequest({ goal, target, options }: PlannerLaunch, config: Config): ApiRequest<"plan_goal_stream"> & { mode: "graph" } {
  const base = { goal: goal.trim(), config };
  const input = { images: options.images, literalSlash: options.literalSlash };
  switch (target.kind) {
    case "new": {
      if (target.mode !== "graph") throw new Error("Expected Compile opening");
      if (options.opening && !ownsOpening(target.workbench, options.opening)) {
        throw new Error("Opening belongs to another workbench session");
      }
      const turn = { ...base, ...input, mode: target.mode };
      return target.workbench ? { ...turn, ...target.workbench,
        ...(options.opening && { openingTicket: options.opening.ticket }) } : turn;
    }
    case "revision": return { ...base, ...input, mode: "graph", revisionRunId: target.runId,
      ...(options.commandInstance && { commandInstance: options.commandInstance, requestId: options.requestId }) };
    case "continue": return { ...base, mode: "graph", revisionRunId: target.runId, continuePlanningId: target.planningId };
    case "replacement": return { ...base, mode: "graph", revisionRunId: target.runId, editSequence: target.editSequence };
  }
}
