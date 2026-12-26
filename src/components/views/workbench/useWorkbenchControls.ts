import { useEffect, useState } from "react";
import type { Execution, PlanRouteType, RuntimeActivity, Snapshot } from "../../../types";
import type { GraphAction } from "../../../services/runControls";
import { resolveGraphPhase } from "../../../lib/graphPhase";
import { isGraphScheduling } from "../../../lib/runPhase";
import { activityStatusText, publicationActivityStatusText } from "./workbenchLabels";

export interface WorkbenchControls {
  onControl: (action: GraphAction, extra?: { node?: string }) => boolean | void | Promise<boolean | void>;
  onOpenApproval: () => void;
  active: boolean;
  locked: boolean;
  isPlanning: boolean;
  publishing: boolean;
  publicationFailed: boolean;
}

interface ControlOptions extends WorkbenchControls {
  state: Snapshot;
  activity: RuntimeActivity[];
  routeType: PlanRouteType;
  selectedNode?: { id: string };
  selectedState?: Snapshot["nodes"][string];
  selectedMerger?: Execution;
  publicationMergerSelected: boolean;
  isNodeMergerSelected: boolean;
  nodeMergerTarget: string;
}

// The backend also checks physical path identity (including aliases) at retry.
function canRetryBesideWorkers(state: Snapshot): boolean {
  const publication = state.publication;
  if (!publication || state.stopRequested || state.batchHandoff?.recoveryExecutionIds.length !== 0
    || !state.graph.nodes.some(node => node.isolatedWorkspace != null)
    || state.mergers?.some(item => item.node === "merger" && item.status === "running")) return false;

  const protectedPaths = new Set([publication.repository]);
  const heads = new Set(publication.heads);
  const superseded = new Set(state.supersededExecutionIds);
  for (const item of state.executions) {
    if (item.status === "completed" && item.after && heads.has(item.after) && !superseded.has(item.id)) {
      protectedPaths.add(item.worktree);
    }
  }
  const overlaps = (item: Execution) =>
    item.status === "running" && (!item.worktree || protectedPaths.has(item.worktree));
  return !state.executions.some(overlaps) && !state.mergers?.some(overlaps);
}

export function useWorkbenchControls({ state, activity, routeType, selectedNode, selectedState, selectedMerger,
  publicationMergerSelected, isNodeMergerSelected, nodeMergerTarget, active, isPlanning, locked,
  publishing, publicationFailed, onControl, onOpenApproval }: ControlOptions) {
  // The runtime lock can delay a pause/resume. Reflect the click immediately.
  const [controlPending, setControlPending] = useState<"pause" | "resume" | null>(null);
  useEffect(() => {
    if (!locked) setControlPending(null);
  }, [locked, state.paused, state.phase]);
  const nodes = Object.values(state.nodes);
  const completed = state.graph.nodes.filter(node => state.nodes[node.id]?.status === "completed").length;
  const resumingPausedWork = nodes.some(n => n.status === "paused" ||
    (state.paused && (n.status === "waiting" || n.status === "dirty")));
  const hasOtherFailures = nodes.some(n => n.status === "failed" || n.status === "blocked");
  const canContinue = !publishing && !publicationFailed && (state.paused || state.canResume === true);
  // Individual retry eligibility comes from the backend, not the Run phase.
  const canContinueNode = (node?: { canResume?: boolean }) =>
    node?.canResume === true && !isPlanning && !publicationFailed && controlPending === null;
  const continueNode = (node: string) => {
    setControlPending("resume");
    return onControl("resume_node", { node });
  };
  const graphPhase = resolveGraphPhase({ isPlanning, approved: state.approved, paused: state.paused,
    canResume: state.canResume, publishing, publicationFailed, phase: state.phase, active,
    nodes: state.nodes, executions: state.executions, mergers: state.mergers });
  const publicationStatus = state.publication?.status;
  const publicationMerging = graphPhase === "merging" || publicationStatus === "merging";
  const publicationWriting = graphPhase === "publishing" || publicationStatus === "publishing";
  const publicationWorking = publicationMerging || publicationWriting;
  const publicationStep = publicationWriting && !publicationMerging ? publicationActivityStatusText(activity) : undefined;
  const activityStatus = publicationStep ?? activityStatusText(activity);
  const publicationWorkingLabel = publicationMerging ? "Merging…"
    : publicationWriting ? publicationStep ?? "Publishing…"
      : selectedMerger?.node === "merger" && selectedMerger.status === "running" ? "Publishing…" : undefined;
  const publicationFailedNow = graphPhase === "publication_failed" || publicationStatus === "failed";
  const hasRunningExecution = state.executions.some(item => item.status === "running") ||
    !!state.mergers?.some(item => item.status === "running");
  const canRetryPublication = state.phase === "publication_failed" && !isPlanning && controlPending === null
    && state.resultExecution?.status !== "running" && (!hasRunningExecution || canRetryBesideWorkers(state));
  const retryPublication = () => {
    setControlPending("resume");
    return onControl("retry_publication");
  };
  const continueSelectedAgent = selectedMerger
    ? publicationMergerSelected && canRetryPublication ? retryPublication
      : isNodeMergerSelected && selectedMerger.status === "failed" && canContinueNode(state.nodes[nodeMergerTarget])
        ? () => continueNode(nodeMergerTarget) : undefined
    : selectedNode && canContinueNode(selectedState) ? () => continueNode(selectedNode.id) : undefined;
  const publicationErrorText = publicationFailedNow ? state.publication?.error ?? "" : "";
  const publicationTarget = publicationWorking || publicationFailedNow ? state.publication?.repository : undefined;
  // A follow-up can retain the previous receipt until its private checkout starts.
  // An empty Planner answer is also "completed", but has no execution to show.
  const scheduling = isGraphScheduling(graphPhase, state);
  const hasCompletedPublication = routeType === "graph" && !scheduling && (publicationStatus === "completed" ||
    (state.phase === "completed" && state.graph.nodes.length > 0 && !publicationStatus));
  // Animate only copy/control group changes, never token ticks or disabled state.
  const footerStatusKey = activityStatus ? `activity:${activityStatus}`
    : publicationFailedNow ? "publication:failed"
      : publicationWorking ? `publication:${publicationMerging ? "merging" : "publishing"}`
        : `phase:${graphPhase}:${state.reviewPending ? "pending" : state.planning?.acceptance?.status ?? ""}:${state.approved ? "approved" : "draft"}:${resumingPausedWork ? "resuming" : "stopped"}:${hasOtherFailures ? "failed" : "clean"}`;
  const footerControlKey = publicationFailedNow ? "publication:failed"
    : graphPhase === "awaiting_approval" ? "approval" : state.approved && !publicationWorking ? "execution" : "none";
  const onToggleExecution = () => {
    const action = canContinue ? "resume" : "pause";
    setControlPending(action);
    onControl(action);
  };
  return {
    footer: { completed, activityStatus, publicationWorking, publicationMerging, publicationFailedNow,
      publicationErrorText, publicationTarget, graphPhase, footerStatusKey, footerControlKey,
      resumingPausedWork, hasOtherFailures, canContinue, controlPending, locked, isPlanning,
      publishing, publicationFailed, canRetryPublication, onRetryPublication: retryPublication, onOpenApproval,
      onReject: () => onControl("reject"), onToggleExecution },
    main: { completed, publicationWorking, hasCompletedPublication, canContinueNode, continueNode, canRetryPublication, retryPublication },
    continueSelectedAgent, publicationWorkingLabel,
    // Standalone Merger and source follow-ups can run outside the running phase.
    working: hasRunningExecution || scheduling || graphPhase === "running" || publicationWorking,
  };
}
