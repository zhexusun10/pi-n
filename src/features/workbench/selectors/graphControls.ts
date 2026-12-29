import type { Snapshot } from "../../../types";
import { runPermissions, capabilityReason } from "../../../lib/runCapabilities";

export function manualNodeControl(state: Snapshot) {
  const action = runPermissions(state).addManualNode;
  return { allowed: action.allowed, reason: capabilityReason(action) };
}

// Presentation may explain why a control is disabled. Only its projection
// authorizes it; a paused Run can still have draining or publishing writers.
export function graphControls(state: Snapshot, localPlanning: boolean) {
  const permissions = runPermissions(state);
  const retry = permissions.retryPublication;
  const resumable = permissions.resume.allowed;
  // While this window is replacing a draft, even a fresh poll may still
  // describe the previous proposal. Never show its buttons on the preview.
  const replacingDraft = localPlanning && !state.approved;
  const graphPhase = replacingDraft ? "planning" : state.workbench?.graphOverride ?? state.phase;
  const canContinue = resumable || (!permissions.pause.allowed && state.paused);
  const toggle = canContinue ? "resume" : "pause";
  const enabled = permissions[toggle].allowed;
  // Prefer a granted control. Phase labels only select the disabled fallback.
  const publication = state.workbench?.publication;
  const footerControlKey = replacingDraft ? "none"
    : retry.allowed ? "publication:failed"
    : permissions.approve.allowed || permissions.reject.allowed ? "approval"
    : enabled ? "execution"
    : publication === "failed" ? "publication:failed"
    : graphPhase === "awaiting_approval" ? "approval"
    : state.approved && !publication ? "execution" : "none";
  return {
    graphPhase, footerControlKey, canContinue, toggle, canToggle: enabled,
    canRetryPublication: retry.allowed,
    toggleReason: capabilityReason(permissions[toggle]),
    retryReason: capabilityReason(retry),
    canApprove: permissions.approve.allowed, canReject: permissions.reject.allowed,
    canEditGraph: permissions.editGraph.allowed,
    // The JSON textarea is local. Applying it to a named Run is separately
    // gated by the editor's captured draft and the current decision.
    canOpenEditor: state.runId === "" || permissions.editGraph.allowed || (localPlanning && !state.capabilities),
    approveReason: capabilityReason(permissions.approve), rejectReason: capabilityReason(permissions.reject),
    editReason: state.runId ? capabilityReason(permissions.editGraph) : undefined,
  } as const;
}
