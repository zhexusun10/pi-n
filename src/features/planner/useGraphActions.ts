import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { executionQueueKind } from "../../lib/steerDelivery";
import { indexExecutionEvents } from "../../services/executionIndex";
import { ComposerDrafts } from "../../services/composerDrafts";
import { deduceRouteType } from "../../services/executionRoute";
import type { graphApi } from "../../services/backend/graph";
import { editableGraphDraft, type GraphDraft } from "../../services/snapshotOrdering";
import type { GraphAction } from "../../services/runControls";
import { captureGraphCommands, createGraphExecutor, type Approval, type GraphCommand } from "./application/graphCommands";
import { createDirectApprovals } from "./application/directApprovals";
import type { Graph, ManualNodeRequest, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { RunReceipts } from "../conversation/useRunReceipts";
import type { RepositoryAccess } from "../../hooks/useRepositoryStatus";
import type { ConversationPort } from "../../services/conversationCommands";
import type { PlannerSession } from "./usePlannerSession";

type StopScope = Parameters<PlannerSession["handleInterrupt"]>;

type GraphDialog = "approval" | "editor";
interface GraphInputs extends Pick<RunContext, "config" | "snapshots" | "index"> {
  dialog: GraphDialog | null;
  foreground: Pick<RunForeground, "run" | "foregroundGeneration" | "busy" | "runNavigation" | "setError">;
  repository: Pick<RepositoryAccess, "requireRepository" | "repositoryBlocked">;
  receipts: Pick<RunReceipts, "publishRunReceipt">;
  conversation: Pick<ConversationPort, "control" | "recoverStopped">;
  commands: Pick<typeof graphApi, "saveGraph" | "updateUnstartedNodeTask" | "addManualNode">;
  setModal: (modal: "approval" | null) => void;
}

export function useGraphActions(state: Snapshot, planner: PlannerSession, drafts: ComposerDrafts, inputs: GraphInputs) {
  const { config, snapshots, conversation, commands, receipts, setModal } = inputs;
  const { run, foregroundGeneration, busy, runNavigation, setError } = inputs.foreground;
  const { requireRepository, repositoryBlocked } = inputs.repository;
  const { publishRunReceipt } = receipts;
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
        publishRunReceipt(result.snapshot, { runId, generation }, { mode: "metadata" });
        // A newer commit can beat this HTTP reply. Don't add the old
        // execution's draft to its replacement, even on the same Run.
        const latest = snapshots.latest(runId) ?? result.snapshot;
        return executionQueueKind(latest, node, id) === (merger ? "merger" : "node") ? result.messages : [];
      }).catch(error => console.warn("Stopped queue confirmation failed:", error));
    }
  }

  const generation = foregroundGeneration.current;
  const connection = snapshots.connection;
  const decisions = useMemo(() => captureGraphCommands(state, routeType, selected, generation, config.repository, connection),
    [state, routeType, selected, generation, config.repository, connection]);
  const { owner, direct } = decisions;
  // A second click can arrive before busy renders, or while a confirmed
  // dialog is animating out. A new opening gets its own claim.
  const dialog = useMemo(() => ({ kind: inputs.dialog, claimed: false, owner }), [inputs.dialog, generation]);
  const ownsDialog = useStableCallback((ticket: typeof dialog) => ticket === dialog);
  const submitDialog = async (kind: GraphDialog, work: () => Promise<boolean>) => {
    if (dialog.kind !== kind || dialog.claimed || !ownsDialog(dialog)) return false;
    dialog.claimed = true;
    let consumed = false;
    try {
      consumed = await work();
      return consumed;
    } finally {
      if (!consumed) dialog.claimed = false;
    }
  };
  const { current, execute } = createGraphExecutor({
    foregroundGeneration, runNavigation, run, snapshots, requireRepository, control: conversation.control,
    recoverStopped, publishRunReceipt,
  });

  const interruptOwned = useStableCallback(async (source: typeof owner, stop: PlannerSession["handleInterrupt"], scope: StopScope) => {
    if (!current(source)) return;
    const stopped = await stop(...scope);
    if (stopped) recoverStopped(stopped, scope);
  });
  const interrupt = useCallback((...scope: StopScope) => interruptOwned(owner, planner.handleInterrupt, scope),
    [interruptOwned, owner, planner.handleInterrupt]);

  // Only this dialog can authorize a Compile approval. Direct dispatch never
  // goes through the dialog callback, even if the route changes while open.
  const review = useRef<Approval | undefined>(undefined);
  const open = useStableCallback((command?: Approval) => {
    if (!command || !current(command.owner)) return;
    review.current = command;
    setModal("approval");
  });
  const openApproval = useCallback(() => open(decisions.review), [open, decisions]);
  const dispatch = useStableCallback(async (command: GraphCommand | undefined) => {
    if (!command) return false;
    const result = await execute(command);
    return result.status === "accepted" && (!!result.current() || (!!result.missingProjection && current(command.owner)));
  });
  const confirm = () => submitDialog("approval", async () => {
    const command = review.current;
    if (!command || !current(command.owner)) return false;
    const close = () => {
      if (review.current !== command || !ownsDialog(dialog)) return;
      review.current = undefined;
      setModal(null);
    };
    if (!decisions.review || decisions.review.draftSequence !== command.draftSequence) {
      close();
      setError("The plan changed. Reload and review it before approving.");
      return false;
    }
    const result = await execute(command, close);
    if (result.status !== "accepted" || !current(command.owner)) return false;
    close();
    return true;
  });
  const control = useCallback((action: GraphAction, extra?: { node?: string }) =>
    action === "approve" ? confirm() : dispatch(decisions.prepare(action, extra?.node)), [confirm, decisions, dispatch]);

  const save = (graph: Graph, draft?: GraphDraft) => submitDialog("editor", async () => {
    const currentDraft = editableGraphDraft(state);
    if (draft?.runId !== currentDraft?.runId || draft?.draftSequence !== currentDraft?.draftSequence ||
        (!draft && state.runId && !state.approved)) {
      setError("Graph changed while editing; reopen the editor and review the current draft");
      return false;
    }
    const result = await execute({
      owner: dialog.owner, action: draft ? "save_graph" : "create_graph",
      send: () => commands.saveGraph(graph, config, draft, draft ? undefined : state.originalGoal),
    });
    if (result.status !== "accepted") return false;
    const createdId = result.missingProjection?.runId;
    if (!draft && createdId && createdId !== owner.runId && !snapshots.isDeleted(createdId)) {
      // The acknowledgement authorizes a read of the new Run, never
      // selection of a guessed projection or a second creation.
      inputs.index.recordRunToWorkspace(createdId, config.repository, state.originalGoal, "graph");
      snapshots.push(createdId);
    }
    const latest = result.current();
    if (latest) {
      setRouteType(deduceRouteType(latest));
      setGoal(latest.originalGoal);
      setSelected("");
    } else if (!result.missingProjection || !current(owner)) return false;
    if (ownsDialog(dialog)) setModal(null);
    return true;
  });

  const updateUnstartedNodeTask = async (
    runId: string,
    node: string,
    oldTask: string,
    task: string,
    branchSequence: number,
  ) => {
    if (!runId || owner.runId !== runId || selected !== node || runNavigation.pendingId !== null) return false;
    if (!owner.source || !Number.isSafeInteger(branchSequence) || branchSequence <= 0 || branchSequence > owner.source.version) return false;
    return dispatch({ owner, node, action: "update_unstarted_node_task",
      send: () => commands.updateUnstartedNodeTask(runId, node, oldTask, task, branchSequence) });
  };

  const addManualNode = useCallback(async (runId: string, request: ManualNodeRequest) => {
    if (!runId || owner.runId !== runId) return false;
    return dispatch({ owner, action: "add_manual_node", send: () => commands.addManualNode(runId, request) });
  }, [owner, commands, dispatch]);

  const [approvals] = useState(createDirectApprovals);
  const status = useSyncExternalStore(approvals.subscribe, () => approvals.status(direct));
  const pending = runNavigation.pendingId !== null;
  const approveDirect = useStableCallback((command: Approval, retry: boolean) => {
    if (!direct || direct.owner.runId !== command.owner.runId || direct.draftSequence !== command.draftSequence ||
        busy || repositoryBlocked || pending || !current(command.owner)) return Promise.resolve(false);
    return approvals.submit(command, retry, async () => (await execute(command)).status, () => {
      const { runId } = command.owner;
      return snapshots.isDeleted(runId) || !!snapshots.latest(runId)?.approved;
    });
  });
  useEffect(() => {
    if (direct && status === "ready" && !busy && !repositoryBlocked && !pending) void approveDirect(direct, false);
  }, [direct, status, busy, repositoryBlocked, pending, approveDirect]);

  return {
    retryDirectApproval: direct && status === "manual" ? () => approveDirect(direct, true) : undefined,
    openApproval, save, interrupt, control, addManualNode,
    updateUnstartedNodeTask,
  };
}
