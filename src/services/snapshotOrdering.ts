import type { Snapshot } from "../types";
import { deduceRouteType } from "./executionRoute";

export type GraphDraft = { runId: string; draftSequence: number };

/** Bind the editor to the snapshot used to initialize its JSON, not the
 * snapshot current when Save is clicked. Approved graphs are templates. */
export function editableGraphDraft(state: Snapshot): GraphDraft | undefined {
  if (!state.runId || state.approved || deduceRouteType(state) !== "graph") return;
  if (state.phase === "rejected" || state.phase === "awaiting_approval" ||
      (state.phase === "completed" && !state.graph.nodes.length)) {
    return { runId: state.runId, draftSequence: state.approvalSequence ?? snapshotEventSequence(state) };
  }
}

export function snapshotEventSequence(snapshot: Pick<Snapshot, "events">): number {
  return snapshot.events.at(-1)?.sequence ?? 0;
}
