import { useLayoutEffect, useRef, useState } from "react";
import type { Execution, RuntimeActivity, Snapshot } from "../../../types";
import { nodeRecoveryAllowed } from "../../../features/conversation/domain/nodeRecovery";
import type { WorkbenchAction } from "../../../services/runControls";
import { graphControls } from "../../../features/workbench/selectors/graphControls";
import { runCapabilities } from "../../../lib/runCapabilities";
import { activityStatusText, publicationActivityStatusText } from "./workbenchLabels";

export interface WorkbenchControls {
  onControl: (action: WorkbenchAction, extra?: { node?: string }) => boolean | void | Promise<boolean | void>;
  onOpenApproval: () => void;
  locked: boolean;
  isPlanning: boolean;
}

interface ControlOptions extends WorkbenchControls {
  state: Snapshot;
  activity: RuntimeActivity[];
  selectedNode?: { id: string };
  selectedState?: Snapshot["nodes"][string];
  latestAttempt: boolean;
  selectedMerger?: Execution;
  publicationMergerSelected: boolean;
  isNodeMergerSelected: boolean;
  nodeMergerTarget: string;
}

export function useWorkbenchControls({ state, activity, selectedNode, selectedState, latestAttempt, selectedMerger,
  publicationMergerSelected, isNodeMergerSelected, nodeMergerTarget, isPlanning, locked,
  onControl, onOpenApproval }: ControlOptions) {
  const controls = graphControls(state, isPlanning);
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
  const send = async (action: WorkbenchAction, node?: string) => {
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
  const completed = state.graph.nodes.filter(node => state.nodes[node.id]?.status === "completed").length;
  const resumingPausedWork = state.workbench?.resumingPausedWork === true;
  const hasOtherFailures = state.workbench?.hasOtherFailures === true;
  const canContinueNode = (node?: { canResume?: boolean }) =>
    !!projected && !isPlanning && controlPending === null && nodeRecoveryAllowed(state, node);
  const continueNode = (node: string) => canContinueNode(state.nodes[node]) && send("resume_node", node);
  const publicationStatus = state.workbench?.publication;
  const publicationMerging = publicationStatus === "merging";
  const publicationWriting = publicationStatus === "publishing";
  const publicationWorking = publicationMerging || publicationWriting;
  const publicationStep = publicationWriting && !publicationMerging ? publicationActivityStatusText(activity) : undefined;
  const activityStatus = publicationStep ?? activityStatusText(activity);
  const publicationWorkingLabel = publicationMerging ? "Merging…"
    : publicationWriting ? publicationStep ?? "Publishing…"
      : selectedMerger?.mergerTarget?.kind === "publication" && selectedMerger.status === "running" ? "Publishing…" : undefined;
  const publicationFailedNow = publicationStatus === "failed";

  const canRetryPublication = controls.canRetryPublication && controlPending === null;
  const retryPublication = () => canRetryPublication && send("retry_publication");
  const continueSelectedAgent = !latestAttempt ? undefined : selectedMerger
    ? publicationMergerSelected && canRetryPublication ? retryPublication
      : isNodeMergerSelected && selectedMerger.composer === "continue" && canContinueNode(state.nodes[nodeMergerTarget])
        ? () => continueNode(nodeMergerTarget) : undefined
    : selectedNode && canContinueNode(selectedState) ? () => continueNode(selectedNode.id) : undefined;
  const publicationErrorText = publicationFailedNow ? state.publication?.error ?? "" : "";
  const publicationTarget = publicationWorking || publicationFailedNow ? state.publication?.repository : undefined;
  // Animate only copy/control group changes, never token ticks or disabled state.
  const footerStatusKey = activityStatus ? `activity:${activityStatus}`
    : publicationFailedNow ? "publication:failed"
      : publicationWorking ? `publication:${publicationMerging ? "merging" : "publishing"}`
        : `phase:${graphPhase}:${state.approved ? "approved" : "draft"}:${resumingPausedWork ? "resuming" : "stopped"}:${hasOtherFailures ? "failed" : "clean"}`;
  const footerControlKey = publicationFailedNow ? "publication:failed"
    : graphPhase === "awaiting_approval" ? "approval" : state.approved && !publicationWorking ? "execution" : "none";
  return {
    footer: { ...controls, completed, activityStatus, publicationWorking, publicationMerging, publicationFailedNow,
      publicationErrorText, publicationTarget, footerStatusKey, footerControlKey,
      resumingPausedWork, hasOtherFailures, controlPending, locked,
      canRetryPublication, onRetryPublication: retryPublication, onOpenApproval,
      onReject: () => controls.canReject && onControl("reject"),
      onToggleExecution: () => controls.canToggle && send(controls.toggle) },
    main: { canContinueNode, continueNode, canRetryPublication, retryPublication },
    continueSelectedAgent, publicationWorkingLabel,
    // Standalone Merger and source follow-ups can run outside the running phase.
    working: projected?.live === true,
  };
}
