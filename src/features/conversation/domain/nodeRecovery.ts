import type { Snapshot } from "../../../types";
import { currentObservation, runCapabilities } from "../../../lib/runCapabilities";

export function directRecovery(view: Snapshot) {
  const hint = view.workbench?.directRecovery;
  if (view.planType === "serial" && hint && hint.recoverySequence === view.eventCursor) return hint;
}

/** A late delivery can revoke a lost-host action without a new event.
 * Never turn a stale Copy request into navigation without the copy. */
export function canRestartDirect(displayed: Snapshot, view: Snapshot, latest: Snapshot | undefined, copy: boolean) {
  const action = directRecovery(displayed)?.action;
  return (action === "new" || (!copy && action === "reinvoke")) &&
    !!latest && currentObservation(displayed, view) && currentObservation(view, latest) &&
    directRecovery(view)?.action === action && directRecovery(latest)?.action === action;
}

/** Consent to release an observed pause is separate from retrying a failure.
 * A failed publication is also paused, but only an explicit retry may release it. */
export function canResumeAfterIntervention(view: Snapshot) {
  return view.paused && runCapabilities(view)?.resume.allowed === true &&
    (view.planType !== "serial" || directRecovery(view)?.action === "resume");
}

/** Use the selected Runtime's action for Direct and the per-node
 * recovery grant for Compile. Neither is permission to change targets. */
export function nodeRecoveryAllowed(view: Snapshot, node?: { canResume?: boolean }) {
  if (!node) return false;
  if (view.planType === "serial") {
    return directRecovery(view)?.action === "resume";
  }
  return view.planType === "graph" && node.canResume === true;
}
