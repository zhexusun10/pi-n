import type { ChatMessage, PlanRouteType, Snapshot } from "../../../types";
import { captureDecision } from "../../../lib/runCapabilities";
import type { ComposerDestination } from "../domain/composerTarget";
import { nodeEditTarget } from "./editTarget";

type Target =
  | { kind: "unstarted"; node: string }
  | { kind: "merger"; node: string; executionId: string }
  | { kind: "node"; selector: ReturnType<typeof nodeEditTarget> }
  | { kind: "planner"; durable: boolean }
  | { kind: "fresh" }
  | { kind: "unavailable"; cause: unknown };

export interface EditSession {
  readonly runId: string;
  readonly branchSequence?: number;
  readonly generation: number;
  readonly routeType: PlanRouteType;
  readonly message: ChatMessage;
  readonly opening: boolean;
  readonly destination: ComposerDestination | null;
  readonly target: Target;
}

export type OpenEditor = (message: ChatMessage, kind?: "body" | "task") => EditSession;

/** Resolve the durable selector exactly once while its row is still displayed.
 * Keep the immutable message and selector, never the whole snapshot or its logs.
 * Saving authorizes recovery separately and cannot change the branch being cut. */
export function openEditSession(state: Snapshot, routeType: PlanRouteType, message: ChatMessage,
  destination: ComposerDestination | null, firstMessageId?: string, kind: "body" | "task" | "version" = "body",
  versionIndex?: number, generation = 0): EditSession {
  const opening = kind !== "task" && (message.id === "msg-initial-goal" || (!message.node && message.id === firstMessageId));
  const branchSequence = captureDecision(state, generation)?.version;
  const base = { runId: state.runId, generation, branchSequence, routeType, message, opening, destination };
  const node = message.node || (routeType === "serial" ? state.graph.nodes[0]?.id : undefined);
  if (kind === "task" && node) {
    if (!message.executionId) return { ...base, target: { kind: "unstarted", node } };
    const selector = { node, executionId: message.executionId, oldText: message.text.trim() };
    return { ...base, target: { kind: "node", selector } };
  }

  const viewedMerger = destination?.kind === "continue" || (destination?.kind === "steer" && destination.role === "merger")
    ? destination.target.executionId : undefined;
  const writerId = message.executionId ?? viewedMerger;
  const merger = writerId && state.mergers?.find(writer => writer.id === writerId);
  if (merger) return { ...base, target: { kind: "merger", node: merger.node, executionId: merger.id } };

  const durablePlanner = routeType === "graph" && !!state.runId && !!(state.planningId || message.plannerSource);
  const durableDirect = routeType === "serial" && state.approved && !!state.graph.nodes.length;
  if (opening && kind !== "version" && !durablePlanner && !durableDirect) return { ...base, target: { kind: "fresh" } };
  if (!node) return { ...base, target: { kind: "planner", durable: durablePlanner } };

  try {
    const original = versionIndex === undefined ? message.text : message.versions?.[versionIndex]?.text ?? "";
    const selector = nodeEditTarget(state, node, message, original.trim(), opening, versionIndex);
    return { ...base, target: { kind: "node", selector } };
  } catch (cause) {
    return { ...base, target: { kind: "unavailable", cause } };
  }
}
