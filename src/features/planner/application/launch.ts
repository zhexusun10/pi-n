import type { ChatMessage, Config, FileAttachment, ImageAttachment, PlanMode } from "../../../types";
import type { Decision } from "../../../lib/runCapabilities";
import type { PlannerRequest } from "../../../services/apiContract.generated";

// The caller chooses an owner when the user acts. A later view or graph
// projection cannot turn a new conversation into a revision or vice versa.
export type PlannerTarget =
  | { kind: "new"; mode: PlanMode }
  | { kind: "revision"; runId: string }
  | { kind: "continue"; runId: string; planningId: string }
  | { kind: "replacement"; runId: string; editSequence: number };

export interface PlannerStartOptions {
  preserveComposer?: boolean;
  commandInstance?: string;
  sentAt?: number;
  fromHome?: boolean;
  onRunStarted?: () => void;
  requestId?: string;
  extensionDraftId?: string;
  literalSlash?: boolean;
  displayText?: string;
  rawText?: string;
  files?: Array<File | FileAttachment>;
  images?: ImageAttachment[];
}

export interface PlannerLaunch {
  goal: string;
  target: PlannerTarget;
  source?: Decision;
  options: PlannerStartOptions;
  editedMessage?: ChatMessage;
}

export type StartPlanner = (launch: PlannerLaunch) => { accepted: boolean; completion: Promise<boolean> };

/** A continuation reopens a retained turn and a replacement claims a saved
 * edit. Neither may post the images in a local preview a second time. */
export function plannerRequest({ goal, target, options }: PlannerLaunch, config: Config): PlannerRequest & { mode: PlanMode } {
  const base = { goal: goal.trim(), config };
  const input = { images: options.images, literalSlash: options.literalSlash };
  switch (target.kind) {
    case "new": return { ...base, ...input, mode: target.mode, extensionDraftId: options.extensionDraftId };
    case "revision": return { ...base, ...input, mode: "graph", revisionRunId: target.runId,
      ...(options.commandInstance && { commandInstance: options.commandInstance, requestId: options.requestId }) };
    case "continue": return { ...base, mode: "graph", revisionRunId: target.runId, continuePlanningId: target.planningId };
    case "replacement": return { ...base, mode: "graph", revisionRunId: target.runId, editSequence: target.editSequence };
  }
}
