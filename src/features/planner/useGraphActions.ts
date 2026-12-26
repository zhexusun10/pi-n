import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../../services/apiErrors";
import { useStableCallback } from "../../hooks/useStableCallback";
import { executionQueueKind } from "../../lib/steerDelivery";
import { indexExecutionEvents } from "../../services/executionIndex";
import { ComposerDrafts } from "../../services/composerDrafts";
import { deduceRouteType } from "../../services/executionRoute";
import type { graphApi } from "../../services/backend/graph";
import { dispatchTiming } from "../../services/turnTiming";
import { editableGraphDraft, snapshotEventSequence, type GraphDraft } from "../../services/snapshotOrdering";
import type { GraphAction } from "../../services/runControls";
import type { Graph, ManualNodeRequest, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { RunReceipts } from "../conversation/useRunReceipts";
import type { RepositoryAccess } from "../../hooks/useRepositoryStatus";
import type { ConversationPort } from "../../services/conversationCommands";
import type { PlannerSession } from "./usePlannerSession";

type StopScope = Parameters<PlannerSession["handleInterrupt"]>;

interface GraphInputs extends Pick<RunContext, "config" | "snapshots"> {
  foreground: Pick<RunForeground, "run" | "foregroundGeneration" | "busy">;
  repository: Pick<RepositoryAccess, "requireRepository" | "repositoryBlocked">;
  receipts: Pick<RunReceipts, "applyForegroundSnapshot" | "setComposerSnapshot">;
  conversation: Pick<ConversationPort, "control" | "recoverStopped">;
  commands: Pick<typeof graphApi, "saveGraph" | "updateUnstartedNodeTask" | "addManualNode">;
  setModal: (modal: "approval" | null) => void;
}

export function useGraphActions(state: Snapshot, planner: PlannerSession, drafts: ComposerDrafts, inputs: GraphInputs) {
  const { config, snapshots, conversation, commands, receipts, setModal } = inputs;
  const { run, foregroundGeneration, busy } = inputs.foreground;
  const { requireRepository, repositoryBlocked } = inputs.repository;
  const { applyForegroundSnapshot } = receipts;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { routeType, selected, setSelected, setGoal, setRouteType } = planner;
  // Capture attempts and draft addresses from the click's render. The Stop
  // reply can already be terminal, or a new attempt can own the same node.
  // Topology Pause stops workers, not the Planner or independent Mergers.
  function recoverStopped(receipt: Snapshot, [target, executionId, kind]: StopScope = []) {
    const { runId } = state;
    if (!runId || receipt.runId !== runId || snapshots.isDeleted(runId)) return;
    const possible = indexExecutionEvents(receipt).queueOwners;
    const merger = kind === "merger";
    const attempts = merger ? state.mergers ?? [] : state.executions;
    for (const { node, id, status } of attempts) {
      if (status !== "running" || !possible.has(id) || (target && target !== node) || (executionId && executionId !== id)) continue;
      const key = merger ? ComposerDrafts.viewKey(selected, id) : ComposerDrafts.viewKey(routeType === "serial" ? "" : node);
      void drafts.recoverStopped(key, { runId, node, executionId: id }, async (signal, requestId) => {
        const result = await conversation.recoverStopped(runId, node, id, signal, requestId);
        if (signal.aborted || snapshots.isDeleted(runId)) return [];
        receipts.setComposerSnapshot(result.snapshot);
        // A newer commit can beat this HTTP reply. Don't add the old
        // execution's draft to its replacement, even on the same Run.
        const latest = snapshots.latest(runId) ?? result.snapshot;
        return executionQueueKind(latest, node, id) === (merger ? "merger" : "node") ? result.messages : [];
      }).catch(error => console.warn("Stopped queue confirmation failed:", error));
    }
  }

  const interrupt = async (...scope: StopScope) => {
    const stopped = await planner.handleInterrupt(...scope);
    if (stopped) recoverStopped(stopped, scope);
  };

  // Polls can replace the draft behind an open dialog. Confirm only the
  // version the user opened, not the latest render of the same Run.
  const approvalSequence = state.approvalSequence ?? snapshotEventSequence(state);
  const review = useRef<{ runId: string; sequence: number } | null>(null);
  const openApproval = useStableCallback(() => {
    review.current = { runId: state.runId, sequence: approvalSequence };
    setModal("approval");
  });

  const control = (action: GraphAction, extra: { node?: string } = {}) => run(async () => {
    const sentAt = performance.now();
    const generation = foregroundGeneration.current;
    // Approve confirms the open dialog; Reject acts on the visible graph
    // directly. Both must carry the version the user actually saw.
    const confirming = action === "approve" && routeType === "graph";
    const dialog = confirming ? review.current : null;
    if (confirming && dialog?.runId !== state.runId) {
      setModal(null);
      throw new Error("The plan changed; reload and review it before approving");
    }
    const startsWork = ["approve", "resume", "resume_node", "retry_publication"].includes(action) && !!state.runId;
    const workToken = startsWork ? Symbol(action) : null;
    if (workToken) beginLocalWork(workToken, state.runId);
    try {
      if (["approve", "resume", "resume_node", "intervene", "resolve", "retry_publication"].includes(action)) {
        await requireRepository(state.config?.repository || config.repository);
      }
      if (generation !== foregroundGeneration.current) return;
      const runId = state.runId;
      const node = extra.node ?? (selected || (routeType === "serial" ? state.graph.nodes[0]?.id : undefined));
      let snapshot: Snapshot;
      if (action === "resume_node" || action === "resolve") {
        if (!node) return false;
        snapshot = await conversation.control(action, { runId, node, recoverySequence: snapshotEventSequence(state) });
      } else if (action === "resume" || action === "retry_publication") {
        snapshot = await conversation.control(action, { runId, recoverySequence: snapshotEventSequence(state) });
      } else if (action === "approve" || action === "reject") {
        if (action === "approve") dispatchTiming("node", sentAt)(runId);
        snapshot = await conversation.control(action, { runId, draftSequence: dialog?.sequence ?? approvalSequence });
      } else {
        snapshot = await conversation.control(action, { runId });
      }
      if (action === "pause") {
        if (snapshot.runId !== runId || snapshots.isDeleted(runId)) return false;
        recoverStopped(snapshot);
      }
      if (!applyForegroundSnapshot(snapshot, generation)) return false;
      setModal(null);
    } catch (error) {
      if (confirming && generation === foregroundGeneration.current && error instanceof ApiRequestError && error.status === 409) {
        setModal(null);
      }
      throw error;
    } finally {
      if (workToken) endLocalWork(workToken);
    }
  });

  const save = (graph: Graph, draft?: GraphDraft) => run(async () => {
    const generation = foregroundGeneration.current;
    if (draft?.runId !== editableGraphDraft(state)?.runId) {
      throw new Error("Graph changed while editing; reopen the editor and review the current draft");
    }
    const snapshot = await commands.saveGraph(graph, config, draft, draft ? undefined : state.originalGoal);
    if (!applyForegroundSnapshot(snapshot, generation)) return false;
    const deduced = deduceRouteType(snapshot);
    setRouteType(deduced);
    setGoal(snapshot.originalGoal);
    setModal(null);
    setSelected("");
  });

  const updateUnstartedNodeTask = (
    runId: string,
    node: string,
    oldTask: string,
    task: string,
  ) => run(async () => {
    if (!runId || state.runId !== runId) return false;
    const generation = foregroundGeneration.current;
    const snapshot = await commands.updateUnstartedNodeTask(runId, node, oldTask, task);
    return applyForegroundSnapshot(snapshot, generation);
  });

  const addManualNode = (runId: string, request: ManualNodeRequest) => run(async () => {
    if (!runId || state.runId !== runId) return false;
    const generation = foregroundGeneration.current;
    const snapshot = await commands.addManualNode(runId, request);
    return applyForegroundSnapshot(snapshot, generation);
  });

  // Direct drafts outlive the selected view. In-flight claims are synchronous
  // (including Strict Mode's second effect); a refusal retires automatic
  // dispatch for that Run and version until the user explicitly retries.
  const directDraft = state.planType === "serial" && routeType === "serial" &&
    !state.approved && state.phase === "awaiting_approval" ? state.runId : "";
  const pendingApprovals = useRef(new Map<string, number>());
  const [refused, setRefused] = useState<ReadonlyMap<string, number>>(() => new Map());
  const needsRetry = !!directDraft && refused.get(directDraft) === approvalSequence;
  const approveDirect = useStableCallback(async (runId: string, sequence: number) => {
    if (!runId || runId !== directDraft || sequence !== approvalSequence || busy || repositoryBlocked ||
        pendingApprovals.current.get(runId) === sequence || snapshots.isDeleted(runId)) return false;
    pendingApprovals.current.set(runId, sequence);
    const ok = await control("approve");
    if (pendingApprovals.current.get(runId) !== sequence) return ok;
    pendingApprovals.current.delete(runId);
    const settled = ok || snapshots.isDeleted(runId) || snapshots.latest(runId)?.approved;
    setRefused(previous => {
      if (settled && !previous.has(runId)) return previous;
      const next = new Map(previous);
      if (settled) next.delete(runId);
      else next.set(runId, sequence);
      return next;
    });
    return ok;
  });
  useEffect(() => {
    if (directDraft && !needsRetry && !busy && !repositoryBlocked) void approveDirect(directDraft, approvalSequence);
  }, [directDraft, approvalSequence, needsRetry, busy, repositoryBlocked, approveDirect]);

  return {
    retryDirectApproval: needsRetry ? () => approveDirect(directDraft, approvalSequence) : undefined,
    openApproval, save, interrupt: useStableCallback(interrupt), control: useStableCallback(control), addManualNode: useStableCallback(addManualNode),
    updateUnstartedNodeTask: useStableCallback(updateUnstartedNodeTask),
  };
}
