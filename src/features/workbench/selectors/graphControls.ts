import type { Snapshot } from "../../../types";
import { runPermissions, capabilityReason } from "../../../lib/runCapabilities";
import { resolveGraphPhase } from "../../../lib/graphPhase";

export function manualNodeControl(state: Snapshot) {
  const action = runPermissions(state).addManualNode;
  return { allowed: action.allowed, reason: capabilityReason(action) };
}

// Presentation may explain why a control is disabled. Only its projection
// authorizes it; a paused Run can still have draining or publishing writers.
export function graphControls(state: Snapshot, isPlanning: boolean, active: boolean, publishing: boolean, publicationFailed: boolean) {
  const permissions = runPermissions(state);
  const retry = permissions.retryPublication;
  const resumable = permissions.resume.allowed;
  const graphPhase = resolveGraphPhase({ isPlanning, approved: state.approved, paused: state.paused,
    canResume: resumable, publishing, publicationFailed, phase: state.phase, active,
    nodes: state.nodes, executions: state.executions, mergers: state.mergers });
  const canContinue = resumable || (!permissions.pause.allowed && state.paused);
  const toggle = canContinue ? "resume" : "pause";
  const enabled = permissions[toggle].allowed;
  return {
    graphPhase, canContinue, toggle, canToggle: !isPlanning && enabled,
    canRetryPublication: !isPlanning && retry.allowed,
    toggleReason: capabilityReason(permissions[toggle]),
    retryReason: capabilityReason(retry),
    canApprove: permissions.approve.allowed, canReject: permissions.reject.allowed,
    canEditGraph: permissions.editGraph.allowed,
    // The JSON textarea is local. Applying it to a named Run is separately
    // gated by the editor's captured draft and the current decision.
    canOpenEditor: state.runId === "" || permissions.editGraph.allowed || (isPlanning && !state.capabilities),
    approveReason: capabilityReason(permissions.approve), rejectReason: capabilityReason(permissions.reject),
    editReason: state.runId ? capabilityReason(permissions.editGraph) : undefined,
  } as const;
}
