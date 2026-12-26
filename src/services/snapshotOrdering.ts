import type { Snapshot } from "../types";
import { deduceRouteType } from "./executionRoute";
import { graphDraft, type GraphDraft } from "../../engine/contracts/run-decision";
export { decisionVersion, graphDraft, recoveryTarget, snapshotEventSequence, type GraphDraft, type RecoveryTarget, type RunView } from "../../engine/contracts/run-decision";

/** Bind the editor to the snapshot used to initialize its JSON, not the
 * snapshot current when Save is clicked. Approved graphs are templates. */
export function editableGraphDraft(state: Snapshot): GraphDraft | undefined {
  if (!state.runId || state.approved || deduceRouteType(state) !== "graph") return;
  if (state.phase === "rejected" || state.phase === "awaiting_approval" ||
      (state.phase === "completed" && !state.graph.nodes.length)) {
    return graphDraft(state);
  }
}
