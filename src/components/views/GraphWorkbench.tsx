import { openEditSession, type EditSession } from "../../features/conversation/application/editSession";
import React, { useRef, useState, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { ChevronsDownUp, ChevronsUpDown, ChevronLeft } from "lucide-react";
import { localizeError, t } from "../../i18n";
import { runPermissions, permissionSource, capabilityReason } from "../../lib/runCapabilities";
import { manualNodeControl } from "../../features/workbench/selectors/graphControls";
import { PlannerEditRestriction } from "./ChatBubbles";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  CHANGES_SPLIT_RATIO_STORAGE_KEY, DEFAULT_CHANGES_SPLIT_RATIO, DEFAULT_SPLIT_RATIO,
  SPLIT_RATIO_STORAGE_KEY, useWorkbenchResizer,
} from "../../hooks/useWorkbenchResizer";
import type {
  Snapshot, PlanRouteType, Config, ManualNodeRequest, PlanningSummary,
  ChatMessage, RuntimeActivity, OpenWorkspaceFileRequest, TranscriptItem,
} from "../../types";
import type { PlannerStreamState } from "../../services/plannerStream";
import { plannerInputView, planningErrorForDisplay } from "../../services/planningRecovery";
import { isMarkdownDocument } from "../../services/markdownFileReferences";
import { referencedFileChange, type FileChangeSelection } from "../../services/referencedFileChange";
import { ComposerDrafts } from "../../services/composerDrafts";
import { conversationCursor, executionDestination, plannerDestination } from "../../features/conversation/domain/composerTarget";
import { executionWithdrawals, projectWithdrawnSteers } from "../../lib/pendingSteers";
import { indexExecutionEvents } from "../../services/executionIndex";
import { indexOriginalImagePathsFromEvents } from "../../services/originalImagePreview";
import { useCollapseCards, usePrefersReducedMotion } from "../../services/displayPreferences";
import { shouldDeferOlderExecutions } from "../../services/transcriptPaging";
import type { GraphCanvas } from "../graph/GraphCanvas";
import type { ConfirmModalState } from "../modals/ConfirmModal";
import { WorkspaceImageProvider } from "../WorkspaceImages";
import { TranscriptEditLocked } from "../TranscriptRow";
import { FilePreviewContext, type FilePreviewRequest } from "../markdownFileLinks";
import { WorkspaceChangesTrigger } from "../changes/WorkspaceChangesPanel";
import type { LocalReview } from "../changes/LocalChangesPane";
import { CreateNodeForm } from "./CreateNodeForm";
import type { CaptureSubmissionView } from "../../features/conversation/application/submission";
import { OpenEditorContext, SubmissionViewContext } from "../ui/prompt-input/shared";
import { GraphRightPane } from "./workbench/GraphRightPane";
import { NodeConversationView } from "./workbench/NodeConversationView";
import { ConversationFind } from "./workbench/ConversationFind";
import { MainConversationView } from "./workbench/MainConversationView";
import { useFileReviewPane } from "./workbench/useFileReviewPane";
import { useSerialConversation } from "./workbench/useSerialConversation";
import { useConversationViewport } from "./workbench/useConversationViewport";
import { useSelectedNodeState } from "./workbench/useSelectedNodeState";
import { usePlannerConversationState } from "./workbench/usePlannerConversationState";
import { useNodeEditor } from "./workbench/useNodeEditor";
import { useSteerPresentation, type MessageActions, type SteerActions } from "./workbench/useSteerPresentation";
import { useWorkbenchControls, type WorkbenchControls } from "./workbench/useWorkbenchControls";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_ACTIVITY: RuntimeActivity[] = [];
const EMPTY_ENV: Record<string, string> = {};

interface GraphWorkbenchProps extends Omit<MessageActions, "onEditMessage">, SteerActions, WorkbenchControls,
  Pick<React.ComponentProps<typeof GraphCanvas>, "nodes" | "edges" | "nodeTypes" | "edgeTypes" | "tokens" | "onCanvasReady"> {
  state: Snapshot;
  transcriptRunId?: string;
  composerDrafts?: ComposerDrafts;
  activity?: RuntimeActivity[];
  routeType: PlanRouteType;
  selected: string;
  setSelected: (name: string) => void;
  selectedMergerId: string;
  setSelectedMergerId: (id: string) => void;
  effectiveMessages: ChatMessage[];
  onInterrupt?: (targetNode?: string, executionId?: string, kind?: "node" | "merger") => void;
  plannerStream: PlannerStreamState;
  isPlanning: boolean;
  streamingPlanner?: boolean;
  recoveredPlanning?: PlanningSummary | null;
  generation?: number;
  plannerBase?: Snapshot;
  onContinuePlanner?: () => boolean | void | Promise<boolean | void>;
  onNewDirect?: (runId: string, copy: boolean) => void;
  revertedPlannerSteerIds?: ReadonlySet<string>;
  onRequestConfirmation: (config: ConfirmModalState) => void;
  followUpQueue?: Array<{ id: string; text: string; node?: string; timestamp: number }>;
  onCancelFollowUp?: (id: string) => void;
  onEditMessage?: (session: EditSession) => void;
  onPreviewManualNode: React.ComponentProps<typeof CreateNodeForm>["onPreview"];
  onAddManualNode: (runId: string, request: ManualNodeRequest) => Promise<boolean>;
  onUpdateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string, branchSequence: number) => Promise<boolean>;
  onOpenEditor: () => void;
  onOpenFile: (request: OpenWorkspaceFileRequest) => void;
  localReview?: LocalReview | null;
  config: Config;
  envOverrides?: Record<string, string>;
  pendingRequest: boolean;
  pendingDirectRequestId?: string;
  failedPlanning?: PlanningSummary | null;
}

function acceptedGraphTool(item: TranscriptItem) {
  return item.toolName === "edit_graph" && item.status === "success" && !item.isError;
}

export const GraphWorkbench: React.FC<GraphWorkbenchProps> = React.memo(function GraphWorkbench(props) {
  const {
    state: sourceState, effectiveMessages: sourceMessages, transcriptRunId = sourceState.runId,
    activity = EMPTY_ACTIVITY, envOverrides = EMPTY_ENV,
    revertedPlannerSteerIds = EMPTY_ID_SET, routeType, selected, setSelected, selectedMergerId, setSelectedMergerId,
    config, pendingRequest, isPlanning, plannerStream, failedPlanning, recoveredPlanning, localReview,
    onRequestConfirmation, onOpenEditor, nodes, edges, nodeTypes, edgeTypes, tokens,
  } = props;
  const revoked = !!sourceState.runId && permissionSource(sourceState) === "revoked";
  const locked = props.locked || revoked;
  const composerDrafts = useMemo(() => props.composerDrafts ?? new ComposerDrafts(), [props.composerDrafts, sourceState.runId]);
  // Output-only snapshots retain the event array. Don't rebuild the filtered
  // log or its index on every byte update after the first withdrawal.
  const index = useMemo(() => indexExecutionEvents(sourceState), [sourceState.events, sourceState.deliveryFacts]);
  const withdrawals = useMemo(() => executionWithdrawals(index), [index]);
  const { events, messages: effectiveMessages } = useMemo(() => {
    const projected = projectWithdrawnSteers(sourceState, sourceMessages, withdrawals);
    return { events: projected.state.events, messages: projected.messages };
  }, [sourceState.events, sourceState.runId, sourceMessages, withdrawals]);
  const state = useMemo(() => events === sourceState.events ? sourceState : { ...sourceState, events }, [events, sourceState]);
  useMemo(() => { indexOriginalImagePathsFromEvents(state.events, state.runId); }, [state.events, state.runId]);
  const cardsCollapsed = useCollapseCards();
  const [compactingAttempts, setCompactingAttempts] = useState<Record<string, boolean>>({});
  const [plannerHistoryCompacting, setPlannerHistoryCompacting] = useState(false);
  const handleAttemptCompacting = useCallback((execId: string, compacting: boolean) => {
    setCompactingAttempts(prev => !!prev[execId] === compacting ? prev : { ...prev, [execId]: compacting });
  }, []);
  const [narrowGraphVisible, setNarrowGraphVisible] = useState(false);
  const conversationSwitchRef = useRef<HTMLButtonElement>(null);
  const busy = locked || isPlanning;
  const manual = manualNodeControl(sourceState);
  const editor = useNodeEditor({ state, selected, setSelected, setSelectedMergerId, busy, manual,
    onCancelEditMessage: props.onCancelEditMessage, onAddManualNode: props.onAddManualNode,
    showConversation(focus) {
      setNarrowGraphVisible(false);
      if (focus && narrowGraphVisible && conversationSwitchRef.current?.getClientRects().length) conversationSwitchRef.current.focus();
    },
  });
  const projection = { state, index, config, envOverrides, effectiveMessages, pendingRequest };
  const { cardIds, allExecutions, nodeMergerTarget, selectedMergerContinuable, ...node } = useSelectedNodeState({
    ...projection, selected, selectedMergerId, attemptId: editor.attemptId, compactingAttempts,
  });
  const { selectedNode, selectedMerger, attempts, isUnrunNode } = node;
  const selectGraphNode = useStableCallback((id: string) => editor.select(id, cardIds));
  const serial = useSerialConversation({ ...projection, routeType, cardsCollapsed, allExecutions, isPlanning,
    pendingDirectRequestId: props.pendingDirectRequestId });
  const deferOlderNodeAttempts = useMemo(() => shouldDeferOlderExecutions(attempts, cardsCollapsed), [attempts, cardsCollapsed]);
  const showExecutionRecords = attempts.length > 1 || (node.waitingForNodeExecution && attempts.length > 0);

  // Promotion keeps the mounted workbench, canvas and scroll position. The
  // parent keys a new workbench only when the conversation actually changes.
  const provisionalRunIdRef = useRef<string | null>(null);
  if (state.runId.startsWith("pending-")) provisionalRunIdRef.current = state.runId;
  const currentRunKey = (state.runId && provisionalRunIdRef.current) || state.runId || state.originalGoal || "initial";
  const nodeView = routeType === "graph" && !!selectedNode;
  // A revision can remove the open card while its conversation is visible.
  // Return to Planner rather than retargeting a stale selection by name.
  useLayoutEffect(() => {
    if (routeType !== "graph" || !selected) return;
    // A task selection has no Merger execution ID. If a helper now owns
    // that card spelling, the original task is gone.
    // A remount may already have a valid Merger selection. Clear it only
    // when the attempt is missing or retired, not on every editor mount.
    const retired = selectedMergerId
      ? !state.mergers?.some(attempt => attempt.id === selectedMergerId) ||
        state.executionHistory?.retiredIds.includes(selectedMergerId) || state.supersededExecutionIds?.includes(selectedMergerId)
      : node.isMerger;
    if (nodeView && !retired) return;
    setSelected("");
    setSelectedMergerId("");
  }, [routeType, selected, selectedMergerId, nodeView, node.isMerger, state.mergers, state.executionHistory, state.supersededExecutionIds,
    setSelected, setSelectedMergerId]);
  // Route resolution and Direct selection don't change the scroller. Creating
  // a node or mounting a publication Merger's first attempt does replace it.
  const paneKey = routeType === "serial" ? "main" : routeType === "graph" && selected ? selected : "planner";
  const creatingNode = editor.creatingNode && routeType === "graph";
  const conversationViewKey = creatingNode ? JSON.stringify([currentRunKey, "create-node"])
    : JSON.stringify([currentRunKey, "conversation", paneKey, nodeView ? "node" : "main"]);
  const inputView = plannerInputView(sourceState, props.plannerBase, props.streamingPlanner ? plannerStream : undefined);
  const { showLivePlanner, readySavedPlannerViewKey, extendsReadyPlannerHistory, plannerQueue, ...planner } = usePlannerConversationState({
    state, inputView, deliveries: index.planner, routeType, isPlanning, plannerStream, streamingPlanner: props.streamingPlanner, recoveredPlanning, failedPlanning, transcriptRunId,
    provisionalRunIdRef, effectiveMessages, revertedPlannerSteerIds,
  });
  // A failed background turn belongs in its own transcript, not in the
  // foreground plan failure banner for an already delivered graph.
  const failure = !isPlanning && failedPlanning && !planner.reviewPlannerIds.has(failedPlanning.planningId)
    ? planningErrorForDisplay(failedPlanning.error || (failedPlanning.status === "failed" ? t("规划阶段异常中断") : ""),
      state.turnOutcome?.status === "stopped" && state.runId === failedPlanning.runId && state.planningId === failedPlanning.planningId) : "";

  const planningFailure = failure && t("规划未通过：") + localizeError(failure);

  const [graphPane, setGraphPane] = useState({ collapsed: false, generation: 0 });
  const [changesPaneRunKey, setChangesPaneRunKey] = useState<string | null>(null);
  const [reference, setReference] = useState<{
    file: FilePreviewRequest; change?: FileChangeSelection; mode: "preview" | "diff"; view: string; returnToChanges: boolean;
  } | null>(null);
  const lookup = useRef<AbortController | null>(null);
  const target = reference?.view === conversationViewKey && reference.file.runId === state.runId ? reference : null;
  const previewFile = target?.mode === "preview" ? target.file : undefined;
  const [rightPaneClosingRunKey, setRightPaneClosingRunKey] = useState<string | null>(null);
  const [changesOverlaySettled, setChangesOverlaySettled] = useState(false);
  const graphPaneNeedsFocus = useRef(false);
  const graphPaneRef = useRef<HTMLDivElement>(null);
  const graphResizerRef = useRef<HTMLDivElement | null>(null);
  const graphCanvasRef = useRef<HTMLDivElement>(null);
  const graphViewportKey = `${currentRunKey}:${graphPane.generation}`;
  const graphPaneCollapsed = graphPane.collapsed;
  // A rejected or in-flight mutation must not reveal an empty topology.
  const hasGraphPane = routeType === "graph" && (state.graph.nodes.length > 0 ||
    (plannerStream.items ?? []).some(acceptedGraphTool) || (plannerStream.tools ?? []).some(acceptedGraphTool));
  const changesPaneOpen = changesPaneRunKey === currentRunKey;
  const hasRightPane = hasGraphPane || changesPaneOpen;
  const showRightPane = hasRightPane && !graphPaneCollapsed;
  const rightPaneClosing = rightPaneClosingRunKey === currentRunKey && !showRightPane;
  const showingChangesPane = showRightPane && changesPaneOpen;
  // Standalone reviews are a temporary screen, not a persistent graph tab.
  const narrowPaneVisible = showRightPane && (!hasGraphPane || narrowGraphVisible);
  const showingRunChanges = showingChangesPane && !previewFile && !localReview;
  const reduceMotion = usePrefersReducedMotion();
  const freezeExitingPane = () => {
    viewport.captureInstantPaneAnchor();
    const pane = graphPaneRef.current;
    if (pane) pane.style.setProperty("--graph-exit-width", `${pane.getBoundingClientRect().width}px`);
  };
  const collapseGraphPane = useStableCallback((): void => {
    lookup.current?.abort();
    freezeExitingPane();
    if (!hasGraphPane) {
      localReview?.onClose();
      setRightPaneClosingRunKey(currentRunKey);
      setChangesOverlaySettled(false);
      setChangesPaneRunKey(null);
      setNarrowGraphVisible(false);
      return;
    }
    graphPaneNeedsFocus.current = true;
    setGraphPane(current => ({ ...current, collapsed: true }));
  });
  const expandGraphPane = useStableCallback((): void => {
    viewport.captureInstantPaneAnchor();
    graphPaneNeedsFocus.current = true;
    setGraphPane(current => ({ ...current, collapsed: false }));
  });
  const focusGraphPaneToggle = useCallback((control: HTMLElement | null) => {
    if (control && graphPaneNeedsFocus.current) {
      control.focus({ preventScroll: true });
      graphPaneNeedsFocus.current = false;
    }
  }, []);
  const setGraphResizerRef = useCallback((control: HTMLDivElement | null) => {
    graphResizerRef.current = control;
    focusGraphPaneToggle(control);
  }, [focusGraphPaneToggle]);
  useLayoutEffect(() => {
    if (showRightPane) focusGraphPaneToggle(graphResizerRef.current);
  }, [showRightPane, focusGraphPaneToggle]);
  const { workbenchRef, isResizing, splitRatio, handleStartResize, handleResizeKeyDown, handleResetResizer } =
    useWorkbenchResizer({
      onCollapse: collapseGraphPane, collapsed: hasGraphPane ? graphPaneCollapsed : !changesPaneOpen,
      storageKey: hasGraphPane ? SPLIT_RATIO_STORAGE_KEY : CHANGES_SPLIT_RATIO_STORAGE_KEY,
      defaultRatio: hasGraphPane ? DEFAULT_SPLIT_RATIO : DEFAULT_CHANGES_SPLIT_RATIO,
    });
  const { planningIds: savedPlannerIds, key: savedPlannerKey } = planner.plannerTranscript;
  const viewport = useConversationViewport({
    state, conversationViewKey, currentRunKey, selected, hasSelectedNode: !!selectedNode, isUnrunNode, isPlanning,
    failureNoticeKey: planningFailure ? `${failedPlanning?.planningId}:${planningFailure}` : "",
    plannerStream, effectiveMessages, execution: node.execution,
    foregroundExecution: routeType === "serial" ? serial.serialExecution
      : selectedNode || savedPlannerIds.length ? attempts.at(-1) : planner.transferLog,
    routeType, showExecutionRecords, savedPlannerCount: savedPlannerIds.length,
    savedPlannerKey, useSavedPlanner: planner.useSavedPlanner,
    readySavedPlannerViewKey, extendsReadyPlannerHistory,
    cardsCollapsed, layout: { showRightPane, isResizing, reduceMotion },
  });
  const destination = nodeView
    ? executionDestination(state, node.isMerger ? "merger" : "task", node.conversationNode, node.execution)
    : routeType === "serial"
      ? executionDestination(state, "task", serial.serialNode?.id, serial.serialExecution)
      : plannerDestination(state.runId, plannerQueue);
  const admittedInput = destination?.kind === "planner" && inputView && !!props.streamingPlanner;
  // Keep typing while the stream waits for its committed owner. A null
  // destination cannot submit, interrupt or address a queue.
  const waitingForPlanner = props.streamingPlanner && isPlanning && routeType !== "serial" && destination === null;
  const captureSubmissionView: CaptureSubmissionView = useStableCallback((kind) => ({
    cursor: conversationCursor(admittedInput ? inputView : sourceState, destination, props.generation),
    follow: kind === "observe" ? () => {} : viewport.prepareSubmissionFollow(kind === "edit" && !reduceMotion),
  }));
  const openEditor = useStableCallback((message: ChatMessage, kind: "body" | "task" = "body") =>
    openEditSession(sourceState, routeType, message, destination, effectiveMessages[0]?.id, kind, props.generation));
  const openMessage = useStableCallback((message: ChatMessage) => props.onEditMessage?.(openEditor(message)));
  const { editingMessage, onCancelEditMessage } = props;
  const messages: MessageActions = {
    editingMessage, onEditMessage: props.onEditMessage ? openMessage : undefined, onCancelEditMessage,
    editPrefillText: props.editPrefillText, onEditPrefillTextChange: props.onEditPrefillTextChange,
    onEditMessageSubmit: props.onEditMessageSubmit, onSendMessage: props.onSendMessage,
  };
  const turns = routeType === "serial" ? serial.serialTurns : node.nodeTurns;
  // A remote edit can remove the row along with its Cancel button. Release
  // the composer only when the original row leaves the projected branch.
  useLayoutEffect(() => {
    if (editingMessage?.target.kind !== "node" || editingMessage.runId !== state.runId) return;
    const id = editingMessage.message.id;
    if (!turns.some(turn => turn.userMessage?.id === id || turn.steerMessages?.some(row => row.id === id))) {
      onCancelEditMessage?.();
    }
  }, [turns, editingMessage, onCancelEditMessage, state.runId]);
  const steer = useSteerPresentation({
    ...messages, state, index, withdrawals, locked: locked && !admittedInput,
    selected: nodeView ? selected : "", selectedMerger: nodeView ? selectedMerger : undefined,
    composerDrafts, turns,
    destination, pendingPlannerSteers: planner.pendingPlannerSteers,
    onWithdrawMessages: props.onWithdrawMessages,
    loadingExecutionIds: viewport.loadingExecutionIds,
    cancelTaskEdit: editor.task.cancelTaskEdit,
  });
  const controls = useWorkbenchControls({
    state: sourceState, activity, selectedNode, selectedState: node.selectedState, selectedMerger,
    latestAttempt: node.execution?.id === node.attempts.at(-1)?.id,
    publicationMergerSelected: node.publicationMergerSelected, isNodeMergerSelected: node.isNodeMergerSelected,
    nodeMergerTarget, locked,
    localPlanning: !!props.streamingPlanner && plannerStream.runId === sourceState.runId && plannerStream.stage === "planning",
    onControl: props.onControl, onOpenApproval: props.onOpenApproval,
  });
  const fileReview = useFileReviewPane({ state, node: nodeView ? selectedNode.id : undefined, attempts,
    working: nodeView ? node.isSelectedNodeWorking : serial.isMainViewWorking || controls.working,
    showing: showingRunChanges, openFile: props.onOpenFile, selection: previewFile ? undefined : target?.change });
  const [openDetailsView, setOpenDetailsView] = useState<string | null>(null);
  const toggleDetailsPanel = useCallback(() => {
    setOpenDetailsView(current => current === conversationViewKey ? null : conversationViewKey);
  }, [conversationViewKey]);
  useEffect(() => { setOpenDetailsView(null); setReference(null); }, [conversationViewKey]);
  useLayoutEffect(() => () => lookup.current?.abort(), [conversationViewKey, fileReview.scopedExecutionIds]);
  const closeChangesPane = useStableCallback(() => {
    localReview?.onClose();
    lookup.current?.abort();
    setReference(null);
    setChangesOverlaySettled(false);
    if (previewFile || !hasGraphPane) setNarrowGraphVisible(false);
    if (!hasGraphPane) {
      freezeExitingPane();
      if (!reduceMotion) setRightPaneClosingRunKey(currentRunKey);
    }
    setChangesPaneRunKey(null);
  });
  const handleChangesOverlayEntered = useCallback(() => setChangesOverlaySettled(true), []);
  const showReview = useStableCallback(async (file?: FilePreviewRequest) => {
    if (file && file.runId !== state.runId) return;
    lookup.current?.abort();
    if (file) {
      const abort = lookup.current = new AbortController();
      const change = await referencedFileChange(state, fileReview, file.path, abort.signal, file.executionId).catch(() => undefined);
      if (abort.signal.aborted) return;
      if (change) localReview?.onClose();
      // Read the current document even when it has a diff. Keep the resolved
      // change so the File changes action can still reveal that exact row.
      const readDocument = change && change.status !== "deleted" && isMarkdownDocument(change.path);
      setReference({
        file: readDocument ? { ...file, path: change.path } : file,
        mode: change && !readDocument ? "diff" : "preview",
        change: change && { item: change, orderVersion: fileReview.orderVersion }, view: conversationViewKey,
        returnToChanges: showingChangesPane && (!previewFile || !!target?.returnToChanges),
      });
    } else if (previewFile && target?.change && !localReview) {
      setReference({ ...target, mode: "diff" });
    } else {
      setReference(null);
    }
    if ((workbenchRef.current?.clientWidth ?? window.innerWidth) <= 720) setNarrowGraphVisible(true);
    if (showingChangesPane) return;
    if (!showRightPane) viewport.captureInstantPaneAnchor();
    setRightPaneClosingRunKey(null);
    setChangesOverlaySettled(Boolean(reduceMotion));
    setChangesPaneRunKey(currentRunKey);
    if (graphPaneCollapsed) setGraphPane(current => ({ ...current, collapsed: false }));
  });
  // A card action is an explicit request, even when another review or a
  // Markdown preview already occupies the right pane.
  const backToChanges = useStableCallback(() => showReview());
  useLayoutEffect(() => {
    if (localReview) backToChanges();
  }, [localReview, backToChanges]);
  const toggleChangesPane = useStableCallback(() => {
    if (showingRunChanges) closeChangesPane();
    else {
      localReview?.onClose();
      showReview();
    }
  });
  const footerSummaryActions = <>
    <WorkspaceChangesTrigger summary={fileReview.summary} isLoaded={fileReview.isLoaded} panelId={fileReview.id}
      isOpen={fileReview.isLoaded && showingRunChanges} onToggle={toggleChangesPane} />
    <button type="button" className="workspace-details-trigger workspace-cards-toggle-trigger"
      data-testid="collapse-cards-trigger" aria-pressed={cardsCollapsed}
      onMouseDown={event => event.preventDefault()} onClick={viewport.toggleCardsCollapsed}>
      <span>{cardsCollapsed ? t("展开卡片") : t("收起卡片")}</span>
      {cardsCollapsed
        ? <ChevronsUpDown size={12} className="workspace-details-chevron" aria-hidden="true" />
        : <ChevronsDownUp size={12} className="workspace-details-chevron" aria-hidden="true" />}
    </button>
  </>;
  const conversation = {
    ...messages, ...steer.conversation, ...viewport.conversation, state, config, routeType, currentRunKey, conversationViewKey, activity,
    publicationWorkingLabel: controls.publicationWorkingLabel, footerSummaryActions, toggleDetailsPanel,
    detailsPanelOpen: openDetailsView === conversationViewKey, handleAttemptCompacting, locked,
    onInterrupt: props.onInterrupt, followUpQueue: props.followUpQueue, onCancelFollowUp: props.onCancelFollowUp,
  };
  return (
    <WorkspaceImageProvider runId={state.runId}>
      <FilePreviewContext.Provider value={showReview}>
      <OpenEditorContext.Provider value={openEditor}>
      <SubmissionViewContext.Provider value={captureSubmissionView}>
      <PlannerEditRestriction.Provider value={!nodeView && routeType === "graph" ? capabilityReason(runPermissions(sourceState).editPlanner) : undefined}>
      <TranscriptEditLocked.Provider value={locked && (nodeView || routeType === "serial")}>
      <section key={currentRunKey}
        className={`workbench ${hasGraphPane ? "" : "standalone-changes"} ${isResizing ? "resizing" : ""} ${showRightPane ? "graph-mode" : "dialogue-only-mode"} ${hasGraphPane && graphPaneCollapsed ? "graph-collapsed" : ""} ${rightPaneClosing ? "right-pane-closing" : ""} ${narrowPaneVisible ? "narrow-graph-visible" : ""} ${isPlanning ? "planning-active" : "historical-settled"} ${viewport.wasLivePlanning ? "was-live-planning" : ""}`}
        ref={workbenchRef} style={{ "--workbench-split-ratio": splitRatio, "--workbench-left-width": `${splitRatio * 100}%` } as React.CSSProperties}>
        {hasRightPane && (
          <div className="workbench-view-switcher" role="group" aria-label={t("工作台视图")}>
            <button type="button" ref={conversationSwitchRef} aria-pressed={!narrowPaneVisible}
              onClick={hasGraphPane ? () => setNarrowGraphVisible(false) : closeChangesPane}>{t("对话视图")}</button>
            {hasGraphPane && (
              <button type="button" aria-pressed={narrowPaneVisible && !changesPaneOpen}
                onClick={() => { lookup.current?.abort(); localReview?.onClose(); setChangesPaneRunKey(null); setNarrowGraphVisible(true); if (graphPaneCollapsed) expandGraphPane(); }}>
                {t("执行拓扑图")}
              </button>
            )}
            {changesPaneOpen && (
              <button type="button" aria-pressed={narrowPaneVisible && changesPaneOpen}
                onClick={() => { setNarrowGraphVisible(true); if (graphPaneCollapsed) expandGraphPane(); }}>
                {previewFile ? t("文件预览") : localReview ? t("本地变更") : t("文件变更")}
              </button>
            )}
          </div>
        )}
        <div ref={viewport.conversationPaneRef} className={`conversation-pane ${showRightPane ? "split" : "full-width"}`}
          style={showRightPane ? undefined : { width: "100%", maxWidth: "100%" }}>
          <ConversationFind reader={viewport.reader}>
            {creatingNode ? (
              <CreateNodeForm key={state.runId} state={state} saving={!!editor.savingNodeId} busy={busy} manual={manual}
                feedbackEnabled={state.config ? undefined : config.feedbackEnabled} onCancel={editor.cancel}
                onPreview={props.onPreviewManualNode} onRequestConfirmation={onRequestConfirmation} onSave={editor.save} />
            ) : nodeView ? (
              <NodeConversationView {...conversation} {...viewport.node} {...node} {...editor.task} selectedNode={selectedNode}
                setSelected={setSelected} setSelectedMergerId={setSelectedMergerId}
                showExecutionRecords={showExecutionRecords} deferOlderNodeAttempts={deferOlderNodeAttempts}
                onUpdateUnstartedNodeTask={props.onUpdateUnstartedNodeTask} onRequestConfirmation={onRequestConfirmation}
                continueSelectedAgent={controls.continueSelectedAgent}
                nodeComposerDisabled={locked || !!editingMessage || !state.approved || node.completedMergerReadOnly ||
                  (!!selectedMerger && !node.selectedMergerRunning && !selectedMergerContinuable)} />
            ) : (
              <MainConversationView onNewDirect={props.onNewDirect} {...conversation} {...viewport.main} {...serial} {...planner} {...controls.main}
                envOverrides={envOverrides}
                isPlanning={isPlanning} plannerStream={plannerStream} failedPlanning={failedPlanning} isUnrunNode={isUnrunNode}
                isMainViewCompacting={serial.isMainViewWorking && ((showLivePlanner && plannerStream.compacting) || plannerHistoryCompacting)}
                compactingAttempts={compactingAttempts} setPlannerHistoryCompacting={setPlannerHistoryCompacting}
                onPlannerQueueAction={steer.onPlannerQueueAction} planningFailure={planningFailure}
                onContinuePlanner={props.onContinuePlanner} mainComposerDisabled={(revoked && !admittedInput && !waitingForPlanner) || !!editingMessage || (locked && !isPlanning)} />
            )}
          </ConversationFind>
        </div>
        {hasGraphPane && graphPaneCollapsed && (
          <button type="button" className="graph-pane-expand" ref={focusGraphPaneToggle}
            aria-label={t("展开执行拓扑图")} aria-expanded={false} onClick={expandGraphPane}>
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
        )}
        {editor.graphMenu}
        <GraphRightPane
          layout={{ showRightPane, hasGraphPane, showingChangesPane, isResizing, splitRatio,
            reduceMotion, graphViewportKey, changesOverlaySettled }}
          graph={{ state, draftFeedbackEnabled: config.feedbackEnabled ?? false,
            paneRef: graphPaneRef, canvasRef: graphCanvasRef, onOpenEditor,
            canvas: { nodes, edges, nodeTypes, edgeTypes, tokens, planning: isPlanning, canvasRef: graphCanvasRef,
              onCanvasReady: props.onCanvasReady, savingNodeId: editor.savingNodeId, onSelect: selectGraphNode, onPaneContextMenu: editor.openGraphMenu } }}
          changes={{ local: localReview, review: { ...fileReview, preview: previewFile, onSelectChanges: backToChanges },
            onClose: previewFile && target?.returnToChanges ? backToChanges : closeChangesPane, onEntered: handleChangesOverlayEntered }}
          footer={controls.footer} setGraphResizerRef={setGraphResizerRef} onStartResize={handleStartResize}
          onResizeKeyDown={handleResizeKeyDown} onResetResizer={handleResetResizer}
          onExitComplete={() => {
            setRightPaneClosingRunKey(null);
            setGraphPane(current => current.collapsed ? { ...current, generation: current.generation + 1 } : current);
          }} />
      </section>
      </TranscriptEditLocked.Provider>
      </PlannerEditRestriction.Provider>
      </SubmissionViewContext.Provider>
      </OpenEditorContext.Provider>
      </FilePreviewContext.Provider>
    </WorkspaceImageProvider>
  );
});
