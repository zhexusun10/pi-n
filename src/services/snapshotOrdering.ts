import type { Snapshot } from "../types";
import { runCapabilities } from "../lib/runCapabilities";
import { graphDraft, type GraphDraft } from "../../engine/contracts/run-decision";
export { graphDraft, recoveryTarget, type GraphDraft, type RecoveryTarget } from "../../engine/contracts/run-decision";

/** Bind the editor to the snapshot used to initialize its JSON, not the
 * snapshot current when Save is clicked. Approved graphs are templates. */
export function editableGraphDraft(state: Snapshot): GraphDraft | undefined {
  const decision = runCapabilities(state);
  if (!decision?.editGraph.allowed || state.approved) return;
  // Rejected drafts and empty answers are editable but not approvable.
  // Their edit token is the observed version, never a synthetic approval.
  if (state.phase === "awaiting_approval") return state.approvalSequence ? graphDraft(state) : undefined;
  return { runId: decision.runId, draftSequence: decision.version };
}
