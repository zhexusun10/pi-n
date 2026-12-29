import { useCallback, useMemo, useRef } from "react";
import { canDispatchFrom, currentObservation, runCapabilities } from "../../lib/runCapabilities";
import { useStableCallback } from "../../hooks/useStableCallback";
import { deduceRouteType } from "../../services/executionRoute";
import type { graphApi } from "../../services/backend/graph";
import { editableGraphDraft, type GraphDraft } from "../../services/snapshotOrdering";
import type { GraphAction } from "../../services/runControls";
import { captureGraphCommands, createGraphExecutor, sameProposal, type Approval, type GraphCommand } from "./application/graphCommands";
import type { Graph, ManualNodeRequest, Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { ConversationWorkbench } from "../conversation/useConversationWorkbench";

type GraphDialog = "approval" | "editor";
interface GraphInputs extends Pick<RunContext, "config" | "snapshots" | "index"> {
  dialog: GraphDialog | null;
  ports: Parameters<typeof createGraphExecutor>[0];
  setError: RunForeground["setError"];
  commands: Pick<typeof graphApi, "saveGraph" | "updateUnstartedNodeTask" | "addManualNode" | "previewManualNode">;
  setModal: (modal: "approval" | null) => void;
}

export function useGraphActions(state: Snapshot,
  workbench: Pick<ConversationWorkbench, "routeType" | "selected" | "setSelected" | "setGoal" | "setRouteType">,
  inputs: GraphInputs) {
  const { config, snapshots, commands, setModal, setError, ports } = inputs;
  const { foregroundGeneration, runNavigation } = ports;
  const { routeType, selected, setSelected, setGoal, setRouteType } = workbench;
  const generation = foregroundGeneration.current;
  const connection = snapshots.connection;
  const decisions = useMemo(() => captureGraphCommands(state, routeType, selected, generation, config.repository, connection),
    [state, routeType, selected, generation, config.repository, connection]);
  const { owner } = decisions;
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
  const { current, execute } = createGraphExecutor(ports);

  // Approval stays bound to the proposal that opened the dialog.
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
    const originalSequence = dialog.owner.approvalSequence ?? dialog.owner.source?.version;
    if (draft?.runId !== currentDraft?.runId ||
        (draft && (!sameProposal(dialog.owner, state) || draft.draftSequence !== originalSequence)) ||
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

  const previewManualNode = useCallback(async (request: ManualNodeRequest, signal: AbortSignal) => {
    const eligible = () => {
      const view = snapshots.getView();
      return !signal.aborted && current(owner) && owner.addManualNode && view.planType === "graph" &&
        runCapabilities(view)?.addManualNode.allowed && canDispatchFrom(owner.source, view, foregroundGeneration.current) &&
        currentObservation(view, snapshots.latest(owner.runId));
    };
    if (!owner.source || !eligible()) return;
    const preview = await commands.previewManualNode(owner.runId, owner.source.version, request, signal);
    if (eligible()) return preview;
  }, [owner, commands, current, foregroundGeneration, snapshots]);

  const addManualNode = useCallback(async (runId: string, request: ManualNodeRequest) => {
    if (!runId || owner.runId !== runId) return false;
    return dispatch({ owner, action: "add_manual_node", send: () => commands.addManualNode(runId, request) });
  }, [owner, commands, dispatch]);

  return {
    openApproval, save, control, previewManualNode, addManualNode,
    updateUnstartedNodeTask,
  };
}
