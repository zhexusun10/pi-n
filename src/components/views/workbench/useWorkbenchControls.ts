import { useLayoutEffect, useRef, useState } from "react";
import type { Execution, PlanRouteType, RuntimeActivity, Snapshot } from "../../../types";
import type { GraphAction } from "../../../services/runControls";
import { graphControls } from "../../../features/workbench/selectors/graphControls";
import { isGraphScheduling } from "../../../lib/runPhase";
import { permissionSource, runCapabilities } from "../../../lib/runCapabilities";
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

export function useWorkbenchControls({ state, activity, routeType, selectedNode, selectedState, selectedMerger,
  publicationMergerSelected, isNodeMergerSelected, nodeMergerTarget, active, isPlanning, locked,
  publishing, publicationFailed, onControl, onOpenApproval }: ControlOptions) {
  const controls = graphControls(state, isPlanning, active, publishing, publicationFailed);
  const projected = runCapabilities(state);
  const { graphPhase } = controls;
  // Claim synchronously, including two keyboard submits in one render.
  // A stale or refused dispatch may never set the global busy flag.
  const [controlPending, setControlPending] = useState<"pause" | "resume" | null>(null);
  const owner = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setControlPending(null);
    return () => { owner.current = null; };
  }, [state.runId]);
  const send = async (action: GraphAction, node?: string) => {
    if (locked || owner.current) return false;
    const operation = owner.current = Symbol(action);
    setControlPending(action === "pause" ? "pause" : "resume");
    try {
      return await onControl(action, node ? { node } : undefined);
    } finally {
      if (owner.current === operation) {
        owner.current = null;
        setControlPending(null);
      }
    }
  };
  const nodes = Object.values(state.nodes);
  const completed = state.graph.nodes.filter(node => state.nodes[node.id]?.status === "completed").length;
  const resumingPausedWork = nodes.some(n => n.status === "paused" ||
    (state.paused && (n.status === "waiting" || n.status === "dirty")));
  const hasOtherFailures = nodes.some(n => n.status === "failed" || n.status === "blocked");
  const canContinueNode = (node?: { canResume?: boolean }) =>
    permissionSource(state) !== "revoked" && node?.canResume === true && !isPlanning && (!!projected || !publicationFailed) && controlPending === null;
  const continueNode = (node: string) => canContinueNode(state.nodes[node]) && send("resume_node", node);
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

  const canRetryPublication = controls.canRetryPublication && controlPending === null;
  const retryPublication = () => canRetryPublication && send("retry_publication");
  const continueSelectedAgent = selectedMerger
    ? publicationMergerSelected && canRetryPublication ? retryPublication
      : isNodeMergerSelected && selectedMerger.status === "failed" && canContinueNode(state.nodes[nodeMergerTarget])
        ? () => continueNode(nodeMergerTarget) : undefined
    : selectedNode && canContinueNode(selectedState) ? () => continueNode(selectedNode.id) : undefined;
  const publicationErrorText = publicationFailedNow ? state.publication?.error ?? "" : "";
  const publicationTarget = publicationWorking || publicationFailedNow ? state.publication?.repository : undefined;
  // A follow-up can retain the previous receipt until its private checkout starts.
  // An empty Planner answer is also "completed", but has no execution to show.
  const scheduling = isGraphScheduling(state.phase, state);
  const hasCompletedPublication = routeType === "graph" && !scheduling && (publicationStatus === "completed" ||
    (state.phase === "completed" && state.graph.nodes.length > 0 && !publicationStatus));
  // Animate only copy/control group changes, never token ticks or disabled state.
  const footerStatusKey = activityStatus ? `activity:${activityStatus}`
    : publicationFailedNow ? "publication:failed"
      : publicationWorking ? `publication:${publicationMerging ? "merging" : "publishing"}`
        : `phase:${graphPhase}:${state.reviewState?.status ?? ""}:${state.approved ? "approved" : "draft"}:${resumingPausedWork ? "resuming" : "stopped"}:${hasOtherFailures ? "failed" : "clean"}`;
  const footerControlKey = publicationFailedNow ? "publication:failed"
    : graphPhase === "awaiting_approval" ? "approval" : state.approved && !publicationWorking ? "execution" : "none";
  return {
    footer: { ...controls, completed, activityStatus, publicationWorking, publicationMerging, publicationFailedNow,
      publicationErrorText, publicationTarget, footerStatusKey, footerControlKey,
      resumingPausedWork, hasOtherFailures, controlPending, locked,
      canRetryPublication, onRetryPublication: retryPublication, onOpenApproval,
      onReject: () => controls.canReject && onControl("reject"),
      onToggleExecution: () => controls.canToggle && send(controls.toggle) },
    main: { completed, publicationWorking, hasCompletedPublication, canContinueNode, continueNode, canRetryPublication, retryPublication },
    continueSelectedAgent, publicationWorkingLabel,
    // Standalone Merger and source follow-ups can run outside the running phase.
    working: projected?.live ?? (scheduling || graphPhase === "running" || publicationWorking ||
      state.executions.some(item => item.status === "running") || !!state.mergers?.some(item => item.status === "running")),
  };
}
