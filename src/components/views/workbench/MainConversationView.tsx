import React, { type MutableRefObject, type RefObject } from "react";
import { AlertCircle, ArrowDown, Clock } from "lucide-react";
import { motion } from "motion/react";
import { t, localizeError } from "../../../i18n";
import type {
  ChatMessage, Config, Execution, ImageAttachment, PlanRouteType, PlanningSummary,
  RuntimeActivity, SessionContext, Snapshot, TokenUsage, TranscriptItem, WorkspaceDirectory,
} from "../../../types";
import type { PlannerEdit } from "../../../lib/plannerOutput";
import { openingEditTime } from "../../../services/conversationBranch";
import type { ViewScrollState } from "../../../services/conversationScroll";
import type { PlannerStreamState } from "../../../services/plannerStream";
import { PromptBox, type PromptBoxSubmitOptions } from "../../ui/chatgpt-prompt-input";
import { MarkdownRenderer } from "../../MarkdownRenderer";
import { ConversationBranches } from "../../ConversationBranches";
import { EditableUserBubble } from "../ChatBubbles";
import type { CardsTransitionPhase } from "../../ActivitySummaryRow";
import { ExecutionTimeTookText, formatSessionStartTime } from "../../ExecutionTimeTook";
import { executionTurnDurationMs, plannerTurnDurationMs } from "../../../services/transcriptDurations";
import { SessionTokenUsage } from "../../SessionTokenUsage";
import { AmbientHookArtifacts } from "../../ambient-hook/AmbientHookArtifacts";
import { ExecutionTranscript, ExecutionTranscriptPlaceholder } from "../../ExecutionTranscript";
import { PlanningActivity } from "../../PlanningActivity";
import { PlannerTranscript } from "../../PlannerTranscript";
import { AnimatedUserTurn } from "../../AnimatedUserTurn";
import { markUserTurnPresented } from "../../../services/messageAnimations";
import { canContinuePlanner } from "../../../services/planningRecovery";
import type { ComposerDrafts, RecalledMessage } from "../../../services/composerDrafts";
import type { SerialTurn } from "../../../features/workbench/selectors/conversationProjection";
import type { SteersForExecution } from "../../../features/workbench/selectors/transcriptSteers";
import { WorkspaceDetailsPanel } from "./WorkspaceDetailsPanel";
import { PlannerSessionDetails } from "./PlannerSessionDetails";
import { ExecutionOverview } from "./ExecutionOverview";
import { isWaitingForBackgroundJobs, nodeCompletionStatusText, plannerSteerLabel } from "./workbenchLabels";

export interface MainConversationViewProps {
  state: Snapshot;
  config: Config;
  repoInfo: WorkspaceDirectory | null;
  envOverrides: Record<string, string>;
  routeType: PlanRouteType;
  effectiveRouteType: PlanRouteType;
  currentRunKey: string;
  conversationViewKey: string;
  transcriptRunId: string;
  isPlanning: boolean;
  plannerStream: PlannerStreamState;
  failedPlanning?: PlanningSummary | null;
  isUnrunNode: boolean;
  isConversationReady: boolean;
  initialFillPending: boolean;
  isUserScrolledUpRef: MutableRefObject<boolean>;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  scrollBottomBtnRef: RefObject<HTMLButtonElement | null>;
  failureNoticeRef: RefObject<HTMLDivElement | null>;
  handleChatScroll: () => void;
  scrollToBottom: () => void;
  conversationRevealStyle: React.CSSProperties;
  serialTurns: SerialTurn[];
  serialExecutions: Execution[];
  serialNode: { id: string; task: string } | undefined;
  serialNodeState: Snapshot["nodes"][string] | undefined;
  serialExecution: Execution | undefined;
  serialSession: { startedAt?: number; priorDurationSeconds?: number };
  serialUsage: TokenUsage | undefined;
  serialContext: SessionContext | undefined;
  serialModelInfo: { model: string; thinkingLevel: string } | null;
  showSerialTokenUsage: boolean;
  serialRetryModelInfo: { model: string; thinkingLevel: string } | null;
  deferOlderSerialExecutions: boolean;
  isSerialExecution: boolean;
  isMainViewWorking: boolean;
  isMainViewCompacting: boolean;
  compactingAttempts: Record<string, boolean>;
  activity: RuntimeActivity[];
  publicationWorking: boolean;
  publicationWorkingLabel?: string;
  hasCompletedPublication: boolean;
  completed: number;
  footerSummaryActions: React.ReactNode;
  detailsPanelOpen: boolean;
  toggleDetailsPanel: () => void;
  handleWorkspaceDetailsBeforeToggle: () => void;
  handleWorkspaceDetailsAfterToggle: () => void;
  foregroundExecutionReady: boolean;
  steersForExecution: SteersForExecution;
  renderSteerBubble: (steer: ChatMessage) => React.ReactNode;
  handleExpandableContentChange: (expanded?: boolean, card?: HTMLElement) => void;
  handleExecutionOutputReady: (execId: string) => void;
  handleExecutionLoadingChange: (execId: string, loading: boolean) => void;
  handleAttemptCompacting: (execId: string, compacting: boolean) => void;
  effectiveCardsCollapsed: boolean;
  cardsTransition: CardsTransitionPhase;
  canEditInlineSteer: boolean;
  handleEditInlineSteer: (executionId: string, node: string, text: string, replacement: string, userTurnOffset?: number, images?: ImageAttachment[]) => boolean | void | Promise<boolean | void>;
  handleInlineUserTurns: (
    execId: string,
    texts: string[],
    complete: boolean,
    turns: { text: string; offset?: number; requestId?: string }[],
    end?: number,
    start?: number,
    steerOffsets?: Readonly<Record<string, number>>,
    steerOffsetsAuthoritative?: boolean,
  ) => void;
  plannerMessages: ChatMessage[];
  plannerFollowUps: readonly ChatMessage[];
  savedPlannerIds: string[];
  savedPlannerKey: string;
  savedPlannerViewKey: string;
  useSavedPlanner: boolean;
  savedPlannerShowsUserTurns: boolean;
  skipFirstPersistedTurn: boolean;
  plannerActivityRunning: boolean;
  livePlanningId?: string;
  reviewPlannerIds: Set<string>;
  plannerSourceFallbacks: Map<string, ChatMessage[]>;
  plannerRowHeightsRef: MutableRefObject<Map<string, number>>;
  conversationScrollStateRef: MutableRefObject<Map<string, ViewScrollState>>;
  updatePlannerRestoredScroll: (scrollTop: number | null) => void;
  setPlannerHistoryCompacting: (compacting: boolean) => void;
  setPlannerHistoryLoading: (loading: boolean) => void;
  setReadySavedPlannerKey: (key: string) => void;
  setReadySavedPlannerViewKey: (key: string) => void;
  setSavedPlannerRecord: React.Dispatch<React.SetStateAction<{ key: string; text: string; hasLatestOutput: boolean }>>;
  plannerEdits: PlannerEdit[];
  renderLivePlanner: boolean;
  livePlannerItems: TranscriptItem[];
  displayedLivePlannerItems: TranscriptItem[];
  pendingPlannerSteers: import("../../../services/plannerSteers").PlannerSteerRow[];
  onPlannerQueueAction?: (id: string, action: import("../../../services/composerDrafts").QueuedMessageAction) => Promise<void>;
  showPlannerDetails: boolean;
  transferLog?: React.ComponentProps<typeof ExecutionTranscript>["execution"];
  plannerTurnHistory: PlanningSummary[];
  planningFailure: string;
  showExecutionOverview: boolean;
  hidePlannerResultCards: boolean;
  setSelected: (node: string) => void;
  setSelectedMergerId: (id: string) => void;
  editingMessage?: ChatMessage | null;
  editPrefillText?: string;
  onEditPrefillTextChange?: (text: string) => void;
  onEditMessage?: (msg: ChatMessage) => void;
  onCancelEditMessage?: () => void;
  onEditMessageSubmit?: (msg: ChatMessage, newText: string, selectedVersion?: number, editedImages?: ImageAttachment[]) => boolean | void | Promise<boolean | void>;
  onSwitchMessageVersion?: (msg: ChatMessage, versionIndex: number) => void;
  onSendMessage: (val: string, options?: PromptBoxSubmitOptions) => boolean | void | Promise<boolean>;
  locked: boolean;
  followUpQueue?: Array<{ id: string; text: string; node?: string; timestamp: number }>;
  onCancelFollowUp?: (id: string) => void;
  composerKey: string;
  composerDrafts: ComposerDrafts;
  composerDraftKey: string;
  handleComposerChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void;
  handleSendMessageWithScroll: (val: string, options?: PromptBoxSubmitOptions) => Promise<boolean>;
  onInterrupt?: (node?: string, executionId?: string, kind?: "node" | "merger") => void;
  restoreUncommittedSteerDrafts: (targetNode?: string) => void;
  withdrawMessages?: (requestId: string) => Promise<RecalledMessage[]>;
  sendQueuedMessage?: () => Promise<void>;
  canContinueNode: (node?: { canResume?: boolean }) => boolean;
  continueNode: (node: string) => void;
  canRetryPublication: boolean;
  retryPublication: () => void;
  onContinuePlanner?: () => boolean | void | Promise<boolean | void>;
  mainComposerDisabled: boolean;
}

export const MainConversationView: React.FC<MainConversationViewProps> = ({
  state,
  config,
  repoInfo,
  envOverrides,
  routeType,
  effectiveRouteType,
  currentRunKey,
  conversationViewKey,
  transcriptRunId,
  isPlanning,
  plannerStream,
  failedPlanning,
  isUnrunNode,
  isConversationReady,
  initialFillPending,
  isUserScrolledUpRef,
  chatScrollRef,
  scrollBottomBtnRef,
  failureNoticeRef,
  handleChatScroll,
  scrollToBottom,
  conversationRevealStyle,
  serialTurns,
  serialExecutions,
  serialNode,
  serialNodeState,
  serialExecution,
  serialSession,
  serialUsage,
  serialContext,
  serialModelInfo,
  showSerialTokenUsage,
  serialRetryModelInfo,
  deferOlderSerialExecutions,
  isSerialExecution,
  isMainViewWorking,
  isMainViewCompacting,
  compactingAttempts,
  activity,
  publicationWorking,
  publicationWorkingLabel,
  hasCompletedPublication,
  completed,
  footerSummaryActions,
  detailsPanelOpen,
  toggleDetailsPanel,
  handleWorkspaceDetailsBeforeToggle,
  handleWorkspaceDetailsAfterToggle,
  foregroundExecutionReady,
  steersForExecution,
  renderSteerBubble,
  handleExpandableContentChange,
  handleExecutionOutputReady,
  handleExecutionLoadingChange,
  handleAttemptCompacting,
  effectiveCardsCollapsed,
  cardsTransition,
  canEditInlineSteer,
  handleEditInlineSteer,
  handleInlineUserTurns,
  plannerMessages,
  plannerFollowUps,
  savedPlannerIds,
  savedPlannerKey,
  savedPlannerViewKey,
  useSavedPlanner,
  savedPlannerShowsUserTurns,
  skipFirstPersistedTurn,
  plannerActivityRunning,
  livePlanningId,
  reviewPlannerIds,
  plannerSourceFallbacks,
  plannerRowHeightsRef,
  conversationScrollStateRef,
  updatePlannerRestoredScroll,
  setPlannerHistoryCompacting,
  setPlannerHistoryLoading,
  setReadySavedPlannerKey,
  setReadySavedPlannerViewKey,
  setSavedPlannerRecord,
  plannerEdits,
  renderLivePlanner,
  livePlannerItems,
  displayedLivePlannerItems,
  pendingPlannerSteers,
  onPlannerQueueAction,
  showPlannerDetails,
  transferLog,
  plannerTurnHistory,
  planningFailure,
  showExecutionOverview,
  hidePlannerResultCards,
  setSelected,
  setSelectedMergerId,
  editingMessage,
  editPrefillText,
  onEditPrefillTextChange,
  onEditMessage,
  onCancelEditMessage,
  onEditMessageSubmit,
  onSwitchMessageVersion,
  onSendMessage,
  locked,
  followUpQueue,
  onCancelFollowUp,
  composerKey,
  composerDrafts,
  composerDraftKey,
  handleComposerChange,
  handleSendMessageWithScroll,
  onInterrupt,
  restoreUncommittedSteerDrafts,
  withdrawMessages,
  sendQueuedMessage,
  canContinueNode,
  continueNode,
  canRetryPublication,
  retryPublication,
  onContinuePlanner,
  mainComposerDisabled,
}) => {
  // A restored opening prompt may only have a run creation record, not a local message.
  const inherited = React.useContext(ConversationBranches)?.inherited;
  const firstEvent = state.events[0];
  const header = plannerMessages[0];
  const hasPlannerHeader = Boolean(header?.text || header?.images?.length || header?.files?.length);
  const plannerEditTime = React.useMemo(() => plannerEdits.length
    ? openingEditTime(state.events, "planner_conversation_edited") : undefined, [plannerEdits, state.events]);
  const openingTime = inherited?.opening_timestamp ?? firstEvent?.planning?.createdAt ??
    (firstEvent && ["planning_started", "created", "routed"].includes(firstEvent.type)
      ? firstEvent.timestamp : plannerTurnHistory[0]?.createdAt);
  // Legacy planner updates without structured rows use the same reveal order.
  let plannerRows = displayedLivePlannerItems;
  if (renderLivePlanner && !livePlannerItems.length) {
    plannerRows = [];
    if (plannerStream.plannerThinking) plannerRows.push({
      id: "live_planner_thinking", type: "thinking", role: "assistant", content: plannerStream.plannerThinking,
      status: isPlanning && plannerStream.plannerThinkingActive ? "running" : "success",
    });
    if (plannerStream.plannerText) plannerRows.push({
      id: "live_planner_text", type: "text", role: "assistant", content: plannerStream.plannerText,
      status: isPlanning ? "running" : "success",
    });
  }
  const latestSerialTurn = serialTurns.at(-1);
  const latestFollowUp = latestSerialTurn && !latestSerialTurn.isInitial && latestSerialTurn.userMessage.delivery !== "steered"
    ? latestSerialTurn : undefined;
  const [finalOutputKey, setFinalOutputKey] = React.useState("");
  const handleFinalOutputReady = React.useCallback((executionId: string) => {
    setFinalOutputKey(`${state.runId}:${executionId}`);
  }, [state.runId]);
  // A completed snapshot can precede the final output page on the opening
  // turn too. Only follow-ups reserve an existing Working row during this gap.
  const awaitingFinalOutput = serialExecution?.status === "completed" &&
    finalOutputKey !== `${state.runId}:${serialExecution.id}`;
  const holdWorkingForReply = awaitingFinalOutput && latestFollowUp?.executions.at(-1)?.id === serialExecution.id;

  return <div className="initial-query-view" data-transcript-budget-key={conversationViewKey}>
    <div
      className={`initial-query-scroll ${isConversationReady ? "conversation-ready" : "conversation-preparing"}`}
      data-transcript-preparing={(!isConversationReady || initialFillPending) && !isUserScrolledUpRef.current ? "true" : undefined}
      data-transcript-following={!isUnrunNode && !isUserScrolledUpRef.current ? "true" : undefined}
      data-edge-scrollbar="workbench"
      ref={chatScrollRef}
      onScroll={handleChatScroll}
      style={conversationRevealStyle}
    >
      <div className="chat-messages-stream">
        {routeType === "serial" ? (
          <div className="serial-turns-container" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {serialTurns.map((turn, index) => {
              const isWaitingExecution =
                turn.executions.length === 0 && !turn.userMessage.executionId && turn.userMessage.delivery !== "steered" &&
                index === serialTurns.length - 1 && isMainViewWorking;

              return (
                <React.Fragment key={turn.id}>
                  {turn.userMessage && (
                    <motion.div
                      className={`chat-message-row user${turn.isInitial ? "" : " planner-follow-up"}`}
                      initial={isConversationReady && isPlanning && turn.isInitial ? { opacity: 0 } : false}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                    >
                      <EditableUserBubble
                        text={turn.userMessage.text.trim()}
                        timestamp={turn.userMessage.timestamp ?? (turn.isInitial ? openingTime : undefined)}
                        images={turn.userMessage.images}
                        files={turn.userMessage.files}
                        editing={editingMessage?.id === turn.userMessage.id}
                        draft={editPrefillText ?? ""}
                        onDraftChange={onEditPrefillTextChange ?? (() => { })}
                        onEdit={onEditMessage && turn.userMessage.delivery !== "node_messaged" && !(turn.isInitial && inherited)
                          ? () => onEditMessage(turn.userMessage!) : undefined}
                        onCancel={() => onCancelEditMessage?.()}
                        onSend={(value, nextImages) => onEditMessageSubmit ? onEditMessageSubmit(turn.userMessage!, value, undefined, nextImages) : onSendMessage(value)}
                        disabled={locked && !isPlanning}
                        versions={turn.userMessage.versions}
                        currentVersionIndex={turn.userMessage.currentVersionIndex}
                        onSwitchVersion={(idx) => onSwitchMessageVersion?.(turn.userMessage!, idx)}
                      />
                    </motion.div>
                  )}
                  {turn.steerMessages
                    ?.filter(steer => !turn.executions.some(exec => exec.id === steer.executionId))
                    .map(renderSteerBubble)}

                  {turn.executions.map((exec) => {
                    const { transcript, fallbackSteers } = steersForExecution(exec, true);
                    return (
                      <React.Fragment key={exec.id}>
                        {/* Pending steers share the conversation column so they keep the
                            same spacing as follow-up turns, whether they are
                            waiting above or below the transcript they steer. */}
                        {fallbackSteers.filter(item => item.position === "before").map(item => renderSteerBubble(item.steer))}
                        <div className="serial-execution-panel">
                          <div className="serial-execution-body">
                            <ExecutionTranscript
                              key={exec.id}
                              runId={state.runId}
                              execution={exec}
                              endOffset={exec.historyEndOffset}
                              loadInPlace={isConversationReady && exec.id === serialExecution?.id}
                              defer={deferOlderSerialExecutions && exec.outputBytes !== undefined && exec.id !== serialExecutions.at(-1)?.id && exec.status !== "running"}
                              foregroundReady={isConversationReady && foregroundExecutionReady}
                              onUserResize={handleExpandableContentChange}
                              onInitialOutputReady={handleExecutionOutputReady}
                              onFinalOutputReady={exec.id === serialExecution?.id ? handleFinalOutputReady : undefined}
                              onLoadingChange={handleExecutionLoadingChange}
                              onCompactingChange={handleAttemptCompacting}
                              {...transcript}
                              cardsCollapsed={effectiveCardsCollapsed}
                              cardsTransition={cardsTransition}
                              onEditUser={canEditInlineSteer && !exec.historyReadOnly ? handleEditInlineSteer : undefined}
                              onInlineUserTurnsChange={handleInlineUserTurns}
                            />
                          </div>
                        </div>
                        {fallbackSteers.filter(item => item.position === "after").map(item => renderSteerBubble(item.steer))}
                      </React.Fragment>
                    );
                  })}
                  {isWaitingExecution && (
                    <div className="serial-execution-panel" aria-hidden="true">
                      <div className="serial-execution-body">
                        <ExecutionTranscriptPlaceholder />
                      </div>
                    </div>
                  )}
                </React.Fragment>
              );
            })}

            <WorkspaceDetailsPanel
              key={`${currentRunKey}:serial`}
              open={detailsPanelOpen}
              onToggle={toggleDetailsPanel}
              label={t("会话信息")}
              showWorking={isMainViewWorking}
              waitingForBackgroundJobs={isWaitingForBackgroundJobs(activity, serialExecution)}
              turnDurationMs={serialExecution?.id === inherited?.execution_id ? undefined : executionTurnDurationMs(serialExecution)}
              workingInPlace={Boolean(latestFollowUp)}
              holdWorkingForReply={holdWorkingForReply}
              compacting={isMainViewWorking && !!serialExecution?.id && !!compactingAttempts[serialExecution.id]}
              workingLabel={nodeCompletionStatusText(activity, serialNode?.id) ?? publicationWorkingLabel}
              summaryAction={footerSummaryActions}
              scrollContainerRef={chatScrollRef}
              onBeforeToggle={handleWorkspaceDetailsBeforeToggle}
              onAfterToggle={handleWorkspaceDetailsAfterToggle}
            >
              <div className="session-details-row">
                <p>Start Time: {formatSessionStartTime(serialSession.startedAt ?? serialExecution?.startedAt)}</p>
                <p>Time Took: <ExecutionTimeTookText execution={serialExecution} priorDurationSeconds={serialSession.priorDurationSeconds} /></p>
              </div>
              <SessionTokenUsage usage={serialUsage} context={serialContext}
                modelInfo={serialModelInfo} showTokens={showSerialTokenUsage} />
              {serialRetryModelInfo && (
                <div className="session-details-row">
                  <p>{t("重试时使用的模型：{0}", serialRetryModelInfo.model)}</p>
                  <p>{t("重试时使用的思维等级：{0}", serialRetryModelInfo.thinkingLevel)}</p>
                </div>
              )}
            </WorkspaceDetailsPanel>
            <AmbientHookArtifacts key={currentRunKey} turns={serialTurns} runId={state.runId} locked={locked}
              working={isMainViewWorking || awaitingFinalOutput} onExpandedChange={handleExpandableContentChange}
              repository={state.config?.repository || config.repository} />
          </div>
        ) : (
          <>
            {hasPlannerHeader && (
              <div
                key={plannerMessages[0].id}
                className={`chat-message-row ${plannerMessages[0].role}`}
              >
                {plannerMessages[0].role === "user" ? (
                  <EditableUserBubble
                    text={plannerMessages[0].text.trim()}
                    timestamp={plannerEditTime ?? plannerMessages[0].timestamp ?? openingTime}
                    images={plannerMessages[0].images}
                    files={plannerMessages[0].files}
                    editing={editingMessage?.id === plannerMessages[0].id}
                    draft={editPrefillText ?? ""}
                    onDraftChange={onEditPrefillTextChange ?? (() => { })}
                    onEdit={onEditMessage && !transferLog ? () => onEditMessage(plannerMessages[0]) : undefined}
                    onCancel={() => onCancelEditMessage?.()}
                    onSend={(value, nextImages) => onEditMessageSubmit ? onEditMessageSubmit(plannerMessages[0], value, undefined, nextImages) : onSendMessage(value)}
                    disabled={locked && !isPlanning}
                    versions={plannerMessages[0].versions}
                    currentVersionIndex={plannerMessages[0].currentVersionIndex}
                    onSwitchVersion={(idx) => onSwitchMessageVersion?.(plannerMessages[0], idx)}
                  />
                ) : (
                  <div className={`chat-bubble-${plannerMessages[0].role} chat-message-${plannerMessages[0].role}`}>
                    <MarkdownRenderer content={plannerMessages[0].text} />
                  </div>
                )}
              </div>
            )}

            {transferLog && (
              <ExecutionTranscript runId={state.runId} execution={transferLog}
                onUserResize={handleExpandableContentChange}
                onInitialOutputReady={handleExecutionOutputReady}
                onLoadingChange={handleExecutionLoadingChange}
                cardsCollapsed={effectiveCardsCollapsed} cardsTransition={cardsTransition} />
            )}

            {/* 历史保存的规划活动记录（如重新加载或未被活动流完全覆盖时） */}
            {savedPlannerIds.length > 0 && (
              <div
                data-transcript-staged={!useSavedPlanner ? "true" : undefined}
                aria-hidden={!useSavedPlanner || undefined}
                style={!useSavedPlanner ? { position: "absolute", left: 0, right: 0, top: 0, height: 0, overflow: "hidden", visibility: "hidden", pointerEvents: "none" } : undefined}
              >
                <PlanningActivity
                  runId={transcriptRunId}
                  planningIds={savedPlannerIds}
                  showUserTurns={savedPlannerShowsUserTurns}
                  skipFirstUser={hasPlannerHeader && skipFirstPersistedTurn}
                  running={plannerActivityRunning}
                  livePlanningId={livePlanningId}
                  dividerSources={reviewPlannerIds}
                  sourceUserFallbacks={plannerSourceFallbacks}
                  rowHeights={plannerRowHeightsRef.current}
                  restoreAnchor={conversationScrollStateRef.current.get(conversationViewKey)?.anchor}
                  onRestoreScroll={updatePlannerRestoredScroll}
                  onCompactingChange={setPlannerHistoryCompacting}
                  onLoadingChange={setPlannerHistoryLoading}
                  onReady={() => {
                    setReadySavedPlannerKey(savedPlannerKey);
                    setReadySavedPlannerViewKey(savedPlannerViewKey);
                  }}
                  onOutputChange={(text, hasLatestOutput) => setSavedPlannerRecord(previous =>
                    previous.key === savedPlannerKey && previous.text === text && previous.hasLatestOutput === hasLatestOutput
                      ? previous : { key: savedPlannerKey, text, hasLatestOutput })}
                  onUserResize={handleExpandableContentChange}
                  cardsCollapsed={effectiveCardsCollapsed}
                  cardsTransition={useSavedPlanner ? cardsTransition : "idle"}
                  staged={!useSavedPlanner}
                  edits={plannerEdits}
                  onEditUser={onEditMessageSubmit ? (text, replacement, _offset, images, piMessageTimestamp, editedImages) =>
                    onEditMessageSubmit({
                      id: `planner-history-${piMessageTimestamp ?? text}`, role: "user", parentId: null,
                      text, images, piMessageTimestamp, runId: state.runId
                    }, replacement, undefined, editedImages) : undefined}
                />
              </div>
            )}

            {plannerFollowUps.map((msg) => (
              <AnimatedUserTurn id={msg.id} animateAppear={msg.animateAppear}
                className="chat-message-row user planner-follow-up" key={msg.id}>
                <EditableUserBubble
                  text={msg.text.trim()}
                  timestamp={msg.timestamp}
                  images={msg.images}
                  files={msg.files}
                  editing={editingMessage?.id === msg.id}
                  draft={editPrefillText ?? ""}
                  onDraftChange={onEditPrefillTextChange ?? (() => { })}
                  onEdit={onEditMessage ? () => onEditMessage(msg) : undefined}
                  onCancel={() => onCancelEditMessage?.()}
                  onSend={(value, nextImages) => onEditMessageSubmit ? onEditMessageSubmit(msg, value, undefined, nextImages) : onSendMessage(value)}
                  disabled={locked && !isPlanning}
                  versions={msg.versions}
                  currentVersionIndex={msg.currentVersionIndex}
                  onSwitchVersion={(idx) => onSwitchMessageVersion?.(msg, idx)}
                />
              </AnimatedUserTurn>
            ))}

            {/* Planner 顺序流式记录：严格按实际发生时序呈现用户追加消息、工具调用、思维链与输出文字 */}
            {renderLivePlanner && plannerRows.length > 0 && (
              <PlannerTranscript items={plannerRows} isPlanning={isPlanning} locked={locked}
                cardsCollapsed={effectiveCardsCollapsed}
                cardsTransition={cardsTransition}
                editingMessage={editingMessage} draft={editPrefillText ?? ""}
                onDraftChange={onEditPrefillTextChange ?? (() => { })} onEditMessage={onEditMessage}
                onCancelEdit={onCancelEditMessage} onEditSubmit={onEditMessageSubmit}
                onSendMessage={onSendMessage} onUserResize={handleExpandableContentChange} />
            )}
            {pendingPlannerSteers.length > 0 && (
              <div className="planner-steer-list" aria-label={t("Planner 待处理消息")} aria-live="polite">
                {pendingPlannerSteers.map(row => {
                  markUserTurnPresented(`msg-${row.id}`);
                  const label = plannerSteerLabel(row);
                  const notice = row.status === "failed" || row.status === "unknown" || row.status === "handled";
                  return (
                    <div className={`planner-steer-entry ${row.status}`} key={row.id}>
                      <div className="chat-message-row user planner-steer-message">
                        <EditableUserBubble text={row.message.text.trim()} timestamp={row.message.timestamp}
                          images={row.message.images} files={row.message.files} queued={row.status === "queued"}
                          deliveryLabel={notice ? undefined : label}
                          onQueueAction={row.status === "queued" && onPlannerQueueAction
                            ? action => onPlannerQueueAction(row.id, action) : undefined}
                          editing={false} draft="" onDraftChange={() => {}} onCancel={() => {}} onSend={() => false} />
                      </div>
                      {notice && <div className="planner-steer-state">{label}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
        {showPlannerDetails && (
          <WorkspaceDetailsPanel
            key={`${currentRunKey}:planner`}
            open={detailsPanelOpen}
            onToggle={toggleDetailsPanel}
            label={t("规划会话信息")}
            showWorking={isMainViewWorking}
            waitingForBackgroundJobs={isWaitingForBackgroundJobs(activity, "planner")}
            turnDurationMs={plannerActivityRunning ? undefined : plannerTurnDurationMs(failedPlanning ?? state.planning ?? plannerTurnHistory.at(-1))}
            workingInPlace={plannerStream.isContinuation && plannerStream.runId === state.runId}
            compacting={isMainViewCompacting}
            workingLabel={publicationWorkingLabel}
            summaryAction={footerSummaryActions}
            scrollContainerRef={chatScrollRef}
            onBeforeToggle={handleWorkspaceDetailsBeforeToggle}
            onAfterToggle={handleWorkspaceDetailsAfterToggle}
          >
            <PlannerSessionDetails state={state} failedPlanning={failedPlanning} config={config}
              envOverrides={envOverrides} isPlanning={isPlanning} startedAt={plannerStream?.startedAt}
              plannerTurnHistory={plannerTurnHistory} />
          </WorkspaceDetailsPanel>
        )}
      </div>

      {/* 规划失败提示 */}
      {planningFailure && (
        <div ref={failureNoticeRef} className="planning-error-notice">
          <AlertCircle size={14} />
          <span>{t("规划未通过：")}{localizeError(planningFailure)}</span>
        </div>
      )}

      {showExecutionOverview && routeType === "graph" && (state.graph.nodes.length > 0 || hasCompletedPublication) && (
        <div className={`planner-result-cards${hidePlannerResultCards ? " is-hidden" : ""}`}
          aria-hidden={hidePlannerResultCards || undefined}
          inert={hidePlannerResultCards ? true : undefined}>
          <div className="planner-result-cards-inner">
            <ExecutionOverview state={state} completed={completed} publicationWorking={publicationWorking}
              hasCompletedPublication={hasCompletedPublication} repository={config?.repository || repoInfo?.path}
              onSelectNode={id => { setSelected(id); setSelectedMergerId(""); }} />
          </div>
        </div>
      )}
    </div>
    <button
      ref={scrollBottomBtnRef}
      type="button"
      className="scroll-to-bottom-btn"
      aria-label={t("跳到最新消息")}
      title={t("跳到最新消息")}
      onClick={scrollToBottom}
    >
      <ArrowDown size={16} aria-hidden="true" />
    </button>
    <motion.div
      className="pane-bottom-chat"
      initial={false}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.48, ease: [0.16, 1, 0.3, 1] }}
    >
      {followUpQueue && followUpQueue.length > 0 && (
        <div className="followup-queue-banner">
          <div className="queue-info">
            <Clock size={12} />
            <span>{t("排队中 (")}{followUpQueue.length}): {followUpQueue[0].text.slice(0, 30)}...</span>
          </div>
          {onCancelFollowUp && (
            <button
              type="button"
              className="queue-cancel-btn"
              onClick={() => onCancelFollowUp(followUpQueue[0].id)}
            >
              {t("取消")}
            </button>
          )}
        </div>
      )}
      <PromptBox
        key={composerKey}
        defaultValue={composerDrafts?.get(composerDraftKey) ?? ""}
        onChange={handleComposerChange}
        layoutId="conversation-composer"
        repository={config?.repository}
        runId={state.runId}
        node={isSerialExecution ? state.graph.nodes[0]?.id : undefined}
        conversationModel
        planMode={effectiveRouteType === "serial" ? "serial" : effectiveRouteType === "graph" ? "graph" : undefined}
        draftStore={composerDrafts}
        draftKey={composerDraftKey}
        onSubmit={handleSendMessageWithScroll}
        isExecuting={isMainViewWorking}
        isWorking={isMainViewWorking}
        onInterrupt={onInterrupt ? () => { restoreUncommittedSteerDrafts(); onInterrupt(); } : undefined}
        onWithdraw={withdrawMessages}
        onSendQueued={sendQueuedMessage}
        onContinue={isSerialExecution && serialNode && canContinueNode(serialNodeState) ? () => continueNode(serialNode.id)
          : routeType === "graph" && canRetryPublication ? retryPublication
            : routeType === "graph" && !isMainViewWorking && canContinuePlanner(failedPlanning ?? state.planning, state.runId)
            ? onContinuePlanner : undefined}
        disabled={mainComposerDisabled}
      />
    </motion.div>
  </div>;
};
