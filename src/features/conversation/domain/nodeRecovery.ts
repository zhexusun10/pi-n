import type { Snapshot } from "../../../types";

/** Use the selected Runtime's action for Direct and the per-node
 * recovery grant for Compile. Neither is permission to change targets. */
export function nodeRecoveryAllowed(view: Snapshot, node?: { canResume?: boolean }) {
  if (!node) return false;
  if (view.planType === "serial") {
    const recovery = view.workbench?.directRecovery;
    return recovery?.action === "resume" && recovery.recoverySequence === view.eventCursor;
  }
  return view.planType === "graph" && node.canResume === true;
}
