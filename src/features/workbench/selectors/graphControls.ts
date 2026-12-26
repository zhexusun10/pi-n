import type { Snapshot } from "../../../types";
import { runPermissions, capabilityReason } from "../../../lib/runCapabilities";
import { resolveGraphPhase } from "../../../lib/graphPhase";
import { publicationRetry } from "../../../lib/runPhase";

export function manualNodeControl(state: Snapshot) {
  const projected = runPermissions(state)?.addManualNode;
  if (projected) return { allowed: projected.allowed, reason: capabilityReason(projected) };
  const unavailable = !state.runId || state.runId.startsWith("pending-") ||
    ["publishing", "merging", "publication_failed", "launching_result", "followup"].includes(state.phase) ||
    state.mergers?.some(merger => merger.status === "running") ||
    (!state.approved && !["awaiting_approval", "rejected"].includes(state.phase)
      && !(state.phase === "completed" && state.graph.nodes.length === 0));
  return { allowed: !unavailable, reason: undefined };
}

// Presentation may explain why a control is disabled. Only its projection
// authorizes it; a paused Run can still have draining or publishing writers.
export function graphControls(state: Snapshot, isPlanning: boolean, active: boolean, publishing: boolean, publicationFailed: boolean) {
  const permissions = runPermissions(state);
  const retry = publicationRetry(state);
  const resumable = permissions?.resume.allowed ?? (!publishing && !publicationFailed && (state.paused || state.canResume === true));
  const graphPhase = resolveGraphPhase({ isPlanning, approved: state.approved, paused: state.paused,
    canResume: resumable, publishing, publicationFailed, phase: state.phase, active,
    nodes: state.nodes, executions: state.executions, mergers: state.mergers });
  const canContinue = resumable || !!(permissions && !permissions.pause.allowed && (state.paused || state.reviewState?.retry === "resume"));
  const toggle = canContinue ? "resume" : "pause";
  const enabled = permissions?.[toggle].allowed ?? (!publishing && !publicationFailed && graphPhase !== "pausing"
    && (canContinue || (state.phase !== "completed" && graphPhase !== "needs_attention")));
  return {
    graphPhase, canContinue, toggle, canToggle: !isPlanning && enabled,
    canRetryPublication: !isPlanning && retry.allowed,
    toggleReason: capabilityReason(permissions?.[toggle]),
    retryReason: capabilityReason(retry),
    canApprove: permissions?.approve.allowed ?? true, canReject: permissions?.reject.allowed ?? true,
    canEditGraph: permissions?.editGraph.allowed ?? true,
    approveReason: capabilityReason(permissions?.approve), rejectReason: capabilityReason(permissions?.reject),
    editReason: capabilityReason(permissions?.editGraph),
  } as const;
}
