import React, { type MutableRefObject, type RefObject } from "react";
import { ArrowDown, ArrowLeft, Clock } from "lucide-react";
import { motion } from "motion/react";
import { t } from "../../../i18n";
import type {
  ChatMessage, Config, Execution, ImageAttachment, PlanRouteType, RuntimeActivity, SessionContext, Snapshot, TokenUsage,
} from "../../../types";
import type { ConfirmModalState } from "../../modals/ConfirmModal";
import { PromptBox, type PromptBoxSubmitOptions } from "../../ui/chatgpt-prompt-input";
import { AnimatedUserTurn } from "../../AnimatedUserTurn";
import { EditableUserBubble } from "../ChatBubbles";
import { NodeTaskCard } from "../NodeTaskCard";
import { ExecutionTranscript, ExecutionTranscriptPlaceholder } from "../../ExecutionTranscript";
import { ExecutionTimeTookText, formatSessionStartTime } from "../../ExecutionTimeTook";
import { executionTurnDurationMs } from "../../../services/transcriptDurations";
import { SessionTokenUsage } from "../../SessionTokenUsage";
import type { CardsTransitionPhase } from "../../ActivitySummaryRow";
import type { ComposerDrafts, RecalledMessage } from "../../../services/composerDrafts";
import type { SteersForExecution } from "../../../features/workbench/selectors/transcriptSteers";
import { ExecutionRecordHeader } from "./ExecutionRecord";
import { WorkspaceDetailsPanel } from "./WorkspaceDetailsPanel";
import { nodeCompletionStatusText } from "./workbenchLabels";
import type { NodeTurn } from "./useSelectedNodeState";

function shortCommit(hash: string | null | undefined, empty: string): string {
  if (!hash) return empty;
  return hash.length > 8 ? hash.slice(0, 8) : hash;
}

export interface NodeConversationViewProps {
  state: Snapshot;
  config: Config;
  routeType: PlanRouteType;
  currentRunKey: string;
  conversationViewKey: string;
  selectedNode: { id: string; task: string };
  selectedState: Snapshot["nodes"][string] | undefined;
  selectedNodeLabel: string;
  nodeTaskText: string;
  conversationNode: string;
  isNodeMergerSelected: boolean;
  publicationMergerSelected: boolean;
  isMerger: boolean;
  selectedMerger: Execution | undefined;
  selectedMergerRunning: boolean;
  completedMergerReadOnly: boolean;
  isUnrunNode: boolean;
  attempts: Execution[];
  execution: Execution | undefined;
  executionSession: { startedAt?: number; priorDurationSeconds?: number };
  executionUsage: TokenUsage | undefined;
  executionContext: SessionContext | undefined;
  snapshotModelInfo: { model: string; thinkingLevel: string } | null;
  showExecutionTokenUsage: boolean;
  retryModelInfo: { model: string; thinkingLevel: string } | null;
  nodeTurns: NodeTurn[];
  showExecutionRecords: boolean;
  waitingForNodeExecution: boolean;
  deferOlderNodeAttempts: boolean;
  foregroundExecutionId?: string;
  foregroundExecutionReady: boolean;
  allowDeferredHistory: boolean;
  collapsedAttemptIds: ReadonlySet<string>;
  openedAttemptIds: ReadonlySet<string>;
  isAttemptExpanded: (exec: Execution, latestId?: string) => boolean;
  handleToggleAttempt: (exec: Execution, attempts: Execution[], latestId: string | undefined, panel: HTMLElement | null) => void;
  isSelectedNodeWorking: boolean;
  isSelectedNodeCompacting: boolean;
  activity: RuntimeActivity[];
  publicationWorkingLabel?: string;
  footerSummaryActions: React.ReactNode;
  detailsPanelOpen: boolean;
  toggleDetailsPanel: () => void;
  handleWorkspaceDetailsBeforeToggle: () => void;
  handleWorkspaceDetailsAfterToggle: () => void;
  isConversationReady: boolean;
  initialFillPending: boolean;
  isUserScrolledUpRef: MutableRefObject<boolean>;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  scrollBottomBtnRef: RefObject<HTMLButtonElement | null>;
  handleChatScroll: () => void;
  scrollToBottom: () => void;
  conversationRevealStyle: React.CSSProperties;
  editingTaskNode: string;
  setEditingTaskNode: (node: string) => void;
  taskDraft: string;
  setTaskDraft: (draft: string) => void;
  editingMessage?: ChatMessage | null;
  editPrefillText?: string;
  onEditPrefillTextChange?: (text: string) => void;
  onEditMessage?: (msg: ChatMessage) => void;
  onCancelEditMessage?: () => void;
  onEditMessageSubmit?: (msg: ChatMessage, newText: string, selectedVersion?: number, editedImages?: ImageAttachment[]) => boolean | void | Promise<boolean | void>;
  onSwitchMessageVersion?: (msg: ChatMessage, versionIndex: number) => void;
  onSendMessage: (val: string, options?: PromptBoxSubmitOptions) => boolean | void | Promise<boolean>;
  onUpdateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string) => Promise<boolean>;
  onRequestConfirmation: (config: ConfirmModalState) => void;
  setSelected: (node: string) => void;
  setSelectedMergerId: (id: string) => void;
  locked: boolean;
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
  continueSelectedAgent?: () => boolean | void | Promise<boolean | void>;
  nodeComposerDisabled: boolean;
}

export const NodeConversationView: React.FC<NodeConversationViewProps> = ({
  state,
  config,
  routeType,
  currentRunKey,
  conversationViewKey,
  selectedNode,
  selectedState,
  selectedNodeLabel,
  nodeTaskText,
  conversationNode,
  isNodeMergerSelected,
  publicationMergerSelected,
  isMerger,
  selectedMerger,
  selectedMergerRunning,
  completedMergerReadOnly,
  isUnrunNode,
  attempts,
  execution,
  executionSession,
  executionUsage,
  executionContext,
  snapshotModelInfo,
  showExecutionTokenUsage,
  retryModelInfo,
  nodeTurns,
  showExecutionRecords,
  waitingForNodeExecution,
  deferOlderNodeAttempts,
  foregroundExecutionId,
  foregroundExecutionReady,
  allowDeferredHistory,
  collapsedAttemptIds,
  openedAttemptIds,
  isAttemptExpanded,
  handleToggleAttempt,
  isSelectedNodeWorking,
  isSelectedNodeCompacting,
  activity,
  publicationWorkingLabel,
  footerSummaryActions,
  detailsPanelOpen,
  toggleDetailsPanel,
  handleWorkspaceDetailsBeforeToggle,
  handleWorkspaceDetailsAfterToggle,
  isConversationReady,
  initialFillPending,
  isUserScrolledUpRef,
  chatScrollRef,
  scrollBottomBtnRef,
  handleChatScroll,
  scrollToBottom,
  conversationRevealStyle,
  editingTaskNode,
  setEditingTaskNode,
  taskDraft,
  setTaskDraft,
  editingMessage,
  editPrefillText,
  onEditPrefillTextChange,
  onEditMessage,
  onCancelEditMessage,
  onEditMessageSubmit,
  onSwitchMessageVersion,
  onSendMessage,
  onUpdateUnstartedNodeTask,
  onRequestConfirmation,
  setSelected,
  setSelectedMergerId,
  locked,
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
  continueSelectedAgent,
  nodeComposerDisabled,
}) => {
  const latestTurn = nodeTurns.at(-1);
  const followUp = latestTurn?.userMessage && !latestTurn.isInitial && latestTurn.userMessage.delivery !== "steered";
  // The placeholder already represents the newest attempt. Apply historical
  // expansion defaults now so a previous failure cannot collapse under Working… on dispatch.
  const latestId = waitingForNodeExecution ? undefined : attempts.at(-1)?.id;

  return <div className="initial-query-view" data-transcript-budget-key={conversationViewKey}>
    <div className="conversation-heading">
      <div className="heading-title-col">
        <h2 title={selectedNodeLabel}>{selectedNodeLabel}</h2>
      </div>
      {routeType === "graph" && (
        <button
          type="button"
          className="back-to-query-btn"
          aria-label={t("返回规划对话")}
          title={t("返回规划对话")}
          onClick={() => { setSelected(""); setSelectedMergerId(""); }}
        >
          <ArrowLeft size={16} />
        </button>
      )}
    </div>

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
        <NodeTaskCard
          key={conversationViewKey}
          taskText={nodeTaskText}
          historyReady={!foregroundExecutionId || foregroundExecutionReady ||
            (showExecutionRecords && collapsedAttemptIds.has(foregroundExecutionId))}
          badgeText={isNodeMergerSelected || publicationMergerSelected ? t("Merger 系统提示词") : undefined}
          editing={editingTaskNode === selectedNode.id}
          draft={taskDraft}
          onDraftChange={setTaskDraft}
          onEdit={!isNodeMergerSelected && !publicationMergerSelected ? () => {
            onCancelEditMessage?.();
            setEditingTaskNode(selectedNode.id);
            setTaskDraft(selectedNode.task);
          } : undefined}
          onCancel={() => setEditingTaskNode("")}
          disabled={locked}
          confirmSave={state.approved && attempts.length > 0 && (selectedState?.status === "running" || attempts.some(a => a.status === "running"))
            ? commit => onRequestConfirmation({
              title: t("节点正在执行"),
              message: t("保存会停止该节点正在执行的进程，并从会话开头以新的任务目标重新运行。"),
              confirmText: t("停止并修改"), danger: true, onConfirm: commit,
            }) : undefined}
          onSave={value => {
            const first = attempts[0];
            if (!first) return onUpdateUnstartedNodeTask(state.runId, selectedNode.id, selectedNode.task, value);
            // A node with prior executions must branch, never reset its history.
            if (!onEditMessageSubmit) return false;
            return onEditMessageSubmit({
              id: `task-${selectedNode.id}`, role: "user", text: selectedNode.task,
              node: selectedNode.id, executionId: first.id, runId: state.runId,
            }, value);
          }}
        />

        {nodeTurns.map((turn, index) => {
          const isWaitingExecution = waitingForNodeExecution && index === nodeTurns.length - 1;

          return (
            <React.Fragment key={turn.id}>
              {turn.userMessage && (
                <AnimatedUserTurn id={turn.userMessage.id} animateAppear={turn.userMessage.animateAppear}
                  className={`chat-message-row user${turn.isInitial ? "" : " planner-follow-up"}`}>
                  <EditableUserBubble
                    text={turn.userMessage.text.replace(/^\[@[^\]]+\]\s*/, "").trim()}
                    timestamp={turn.userMessage.timestamp}
                    images={turn.userMessage.images}
                    files={turn.userMessage.files}
                    editing={editingMessage?.id === turn.userMessage.id}
                    draft={editPrefillText ?? ""}
                    onDraftChange={onEditPrefillTextChange ?? (() => { })}
                    onEdit={onEditMessage && !completedMergerReadOnly && (selectedMerger || turn.userMessage.delivery !== "node_messaged")
                      ? () => { setEditingTaskNode(""); onEditMessage(turn.userMessage!); }
                      : undefined}
                    onCancel={() => onCancelEditMessage?.()}
                    onSend={(value, nextImages) => onEditMessageSubmit ? onEditMessageSubmit(turn.userMessage!, value, undefined, nextImages) : onSendMessage(value)}
                    disabled={locked}
                    versions={turn.userMessage.versions}
                    currentVersionIndex={turn.userMessage.currentVersionIndex}
                    onSwitchVersion={(idx) => onSwitchMessageVersion?.(turn.userMessage!, idx)}
                  />
                </AnimatedUserTurn>
              )}
              {turn.executions.map((exec) => {
                const isExpanded = !showExecutionRecords || isAttemptExpanded(exec, latestId);
                const { transcript, fallbackSteers } = steersForExecution(exec, isExpanded);
                return (
                  <React.Fragment key={exec.id}>
                    <div
                      className={`serial-execution-panel${showExecutionRecords ? " execution-record-panel" : ""}`}
                    >
                      {showExecutionRecords && (
                        <ExecutionRecordHeader execution={exec} expanded={isExpanded} onToggle={(e) => {
                          const panel = e.currentTarget.closest<HTMLElement>(".serial-execution-panel");
                          handleToggleAttempt(exec, attempts, latestId, panel);
                        }} />
                      )}
                      {/* A pending steer that predates the parsed transcript sits
                          under the execution header. Unread steers after it join the
                          conversation column so their turn rhythm matches the rest. */}
                      {fallbackSteers.filter(item => item.position === "before").map(item => renderSteerBubble(item.steer))}
                      {isExpanded && (
                        <div style={{ display: "flex", flexDirection: "column" }}>
                          <ExecutionTranscript
                            runId={state.runId}
                            execution={exec}
                            endOffset={exec.historyEndOffset}
                            loadInPlace={isConversationReady && exec.id === attempts.at(-1)?.id && !openedAttemptIds.has(exec.id)}
                            defer={deferOlderNodeAttempts && exec.outputBytes !== undefined && exec.id !== attempts.at(-1)?.id && exec.status !== "running" && !openedAttemptIds.has(exec.id)}
                            foregroundReady={allowDeferredHistory}
                            onUserResize={handleExpandableContentChange}
                            onInitialOutputReady={handleExecutionOutputReady}
                            onLoadingChange={handleExecutionLoadingChange}
                            onCompactingChange={handleAttemptCompacting}
                            {...transcript}
                            cardsCollapsed={effectiveCardsCollapsed}
                            cardsTransition={cardsTransition}
                            onEditUser={canEditInlineSteer && !exec.historyReadOnly ? handleEditInlineSteer : undefined}
                            onInlineUserTurnsChange={handleInlineUserTurns}
                          />
                        </div>
                      )}
                    </div>
                    {fallbackSteers.filter(item => item.position === "after").map(item => renderSteerBubble(item.steer))}
                  </React.Fragment>
                );
              })}
              {turn.steerMessages
                ?.filter(steer => !turn.executions.some(exec => exec.id === steer.executionId))
                .map(renderSteerBubble)}
              {isWaitingExecution && (
                <div className={`serial-execution-panel${showExecutionRecords ? " execution-record-panel" : ""}`} aria-hidden="true">
                  {showExecutionRecords && attempts.at(-1) && (
                    <ExecutionRecordHeader execution={attempts.at(-1)!} expanded placeholder />
                  )}
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    <ExecutionTranscriptPlaceholder />
                  </div>
                </div>
              )}
            </React.Fragment>
          );
        })}

        <WorkspaceDetailsPanel
          key={`${currentRunKey}:${selectedNode.id}`}
          open={detailsPanelOpen}
          onToggle={toggleDetailsPanel}
          showWorking={isSelectedNodeWorking}
          turnDurationMs={executionTurnDurationMs(execution)}
          workingInPlace={followUp}
          compacting={isSelectedNodeCompacting}
          workingLabel={nodeCompletionStatusText(activity, selectedNode.id) ?? publicationWorkingLabel}
          summaryAction={footerSummaryActions}
          scrollContainerRef={chatScrollRef}
          onBeforeToggle={handleWorkspaceDetailsBeforeToggle}
          onAfterToggle={handleWorkspaceDetailsAfterToggle}
        >
          <p>Workspace: {execution?.worktree || config.repository || "preparing workspace…"}</p>
          <p>Session ID: {execution?.sessionId || "waiting for initialization…"}</p>
          <p>
            Commit:{" "}
            {execution
              ? `${shortCommit(execution.before, "not snapshotted")} → ${shortCommit(execution.after, execution.after === "" ? "direct modification (no snapshot)" : "pending")}`
              : "pending"}
          </p>
          <div className="session-details-row">
            <p>Start Time: {formatSessionStartTime(executionSession.startedAt ?? execution?.startedAt)}</p>
            <p>Time Took: <ExecutionTimeTookText execution={execution} priorDurationSeconds={executionSession.priorDurationSeconds} /></p>
          </div>
          <SessionTokenUsage usage={executionUsage} context={executionContext}
            modelInfo={snapshotModelInfo} showTokens={showExecutionTokenUsage} />
          {retryModelInfo && (
            <div className="session-details-row">
              <p>{t("重试时使用的模型：{0}", retryModelInfo.model)}</p>
              <p>{t("重试时使用的思维等级：{0}", retryModelInfo.thinkingLevel)}</p>
            </div>
          )}
        </WorkspaceDetailsPanel>
      </div>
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
      animate={{ opacity: 1 }}
      transition={{ duration: 0.3, ease: [0.25, 0.1, 0.25, 1] }}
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
        node={conversationNode}
        nodeSessionId={attempts.at(-1)?.sessionId}
        isMerger={Boolean(selectedMerger)}
        draftStore={composerDrafts}
        draftKey={composerDraftKey}
        onSubmit={handleSendMessageWithScroll}
        placeholder={completedMergerReadOnly ? t("Merger 已完成") : undefined}
        isExecuting={isSelectedNodeWorking}
        isWorking={isSelectedNodeWorking}
        onInterrupt={onInterrupt ? () => {
          restoreUncommittedSteerDrafts(conversationNode);
          const runningExecutionId = isMerger
            ? (selectedMergerRunning ? selectedMerger?.id : execution?.id)
            : attempts.find((item) => item.status === "running")?.id;
          onInterrupt(conversationNode, runningExecutionId, isMerger ? "merger" : "node");
        } : undefined}
        onWithdraw={withdrawMessages}
        onSendQueued={sendQueuedMessage}
        onContinue={continueSelectedAgent}
        disabled={nodeComposerDisabled}
      />
    </motion.div>
  </div>;
};
