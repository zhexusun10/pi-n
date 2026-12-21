import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { localizeError, t } from "../../../i18n";
import { useStableCallback } from "../../../hooks/useStableCallback";
import type { ChatMessage, Execution, ImageAttachment, Snapshot } from "../../../types";
import type { PromptBoxSubmitOptions } from "../../ui/chatgpt-prompt-input";
import type { PlannerSteerRow } from "../../../services/plannerSteers";
import { ComposerDrafts, type QueueOwner, type QueuedMessageAction, type QueuedMessageSelection, type RecalledMessage } from "../../../services/composerDrafts";
import type { ConversationTurnShape } from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { indexTranscriptSteers, type SteersForExecution } from "../../../features/workbench/selectors/transcriptSteers";
import { AnimatedUserTurn } from "../../AnimatedUserTurn";
import { createUuid } from "../../../lib/uuid";
import { inlineSteerKey, nodeInstructionText } from "../../../lib/steerDelivery";
import {
  type ExecutionWithdrawals, projectLiveSteerWithdrawals, isPendingSteer, liveSteerConsumed,
  type InlineUserTurnWindow, type LiveSteerMarker,
} from "../../../lib/pendingSteers";
import { EditableUserBubble } from "../ChatBubbles";

export interface MessageActions {
  editingMessage?: ChatMessage | null;
  editPrefillText?: string;
  onEditPrefillTextChange?: (text: string) => void;
  onEditMessage?: (message: ChatMessage) => void;
  onCancelEditMessage?: () => void;
  onEditMessageSubmit?: (message: ChatMessage, newText: string, selectedVersion?: number, images?: ImageAttachment[]) => boolean | void | Promise<boolean | void>;
  onSwitchMessageVersion?: (message: ChatMessage, targetIndex: number) => void;
  onSendMessage: (text: string, options?: PromptBoxSubmitOptions) => boolean | void | Promise<boolean>;
}

export interface SteerActions {
  onWithdrawMessages?: (owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) => Promise<RecalledMessage[]>;
}

interface Options extends MessageActions, SteerActions {
  state: Snapshot;
  withdrawals: ExecutionWithdrawals;
  index: ExecutionEventIndex;
  allExecutions: Execution[];
  turns: ConversationTurnShape[];
  pendingPlannerSteers: PlannerSteerRow[];
  plannerView: boolean;
  livePlanningId?: string;
  selected: string;
  selectedMerger?: Execution;
  targetNode?: string;
  locked: boolean;
  composerDrafts: ComposerDrafts;
  loadingExecutionIds: ReadonlySet<string>;
  followSubmittedMessage: () => void;
  setEditingTaskNode: (id: string) => void;
}

type Windows = Record<string, InlineUserTurnWindow>;
const EMPTY_WINDOWS: Windows = {};

// A child can report during layout, before the parent's switch effect. Key
// reports by view rather than clearing the first report on every remount.
function useInlineTurns(view: string) {
  const [report, setReport] = useState({ view, windows: EMPTY_WINDOWS });
  const handleInlineUserTurns = useCallback((execId: string, texts: string[], complete: boolean,
    turns: { text: string; offset?: number; requestId?: string }[], end?: number, start?: number,
    steerOffsets?: Readonly<Record<string, number>>, steerOffsetsAuthoritative?: boolean) => {
    setReport(prev => {
      const windows = prev.view === view ? prev.windows : EMPTY_WINDOWS;
      const previous = windows[execId];
      const sameOffsets = previous?.steerOffsets === steerOffsets || (
        !!previous?.steerOffsets && !!steerOffsets &&
        Object.keys(previous.steerOffsets).length === Object.keys(steerOffsets).length &&
        Object.entries(steerOffsets).every(([key, value]) => previous.steerOffsets?.[key] === value)
      );
      return previous && previous.complete === complete && previous.start === start && previous.end === end &&
        previous.steerOffsetsAuthoritative === steerOffsetsAuthoritative && sameOffsets &&
        previous.texts.length === texts.length && previous.texts.every((text, i) => text === texts[i]) &&
        previous.turns?.length === turns.length && previous.turns.every((turn, i) =>
          turn.text === turns[i].text && turn.offset === turns[i].offset && turn.requestId === turns[i].requestId)
        ? prev : { view, windows: { ...windows, [execId]: { texts, complete, turns, start, end, steerOffsets, steerOffsetsAuthoritative } } };
    });
  }, [view]);
  return { windows: report.view === view ? report.windows : EMPTY_WINDOWS, handleInlineUserTurns };
}

export function useSteerPresentation({ state, withdrawals, index, allExecutions, turns,
  selected, selectedMerger, targetNode, pendingPlannerSteers, plannerView, livePlanningId, locked, loadingExecutionIds,
  composerDrafts, followSubmittedMessage, setEditingTaskNode, editingMessage, editPrefillText, onEditPrefillTextChange,
  onEditMessage, onCancelEditMessage, onEditMessageSubmit, onSwitchMessageVersion, onSendMessage,
  onWithdrawMessages }: Options) {
  const { windows, handleInlineUserTurns } = useInlineTurns(`${state.runId}\u0000${selected}`);
  const [liveSteers, setLiveSteers] = useState<LiveSteerMarker[]>([]);
  const composerDraftKey = ComposerDrafts.viewKey(selected, selectedMerger?.id);
  const readOnly = selectedMerger?.status === "completed";
  // Both shortcuts and row actions capture this view's actual attempt.
  // A task may share the wire name of a Merger, not its execution ID.
  const execution = plannerView ? undefined : selectedMerger ?? [...state.executions].reverse()
    .find(item => item.node === targetNode && item.status === "running");
  const owner: QueueOwner | undefined = plannerView && livePlanningId
    ? { runId: state.runId, planningId: livePlanningId }
    : execution?.status === "running" && !index.stopped.has(execution.id)
      ? { runId: state.runId, node: execution.node, executionId: execution.id } : undefined;
  const executionById = useMemo(() => new Map(allExecutions.map(exec => [exec.id, exec])), [allExecutions]);
  const previousWithdrawals = useRef({ runId: state.runId, removed: new Set<number>() });
  useEffect(() => {
    const previous = previousWithdrawals.current;
    const { removed } = withdrawals;
    if (previous.runId !== state.runId) setLiveSteers([]);
    else if ([...removed].some(sequence => !previous.removed.has(sequence))) {
      setLiveSteers(markers => projectLiveSteerWithdrawals(markers, withdrawals, previous.removed));
    }
    previousWithdrawals.current = { runId: state.runId, removed };
  }, [state.runId, withdrawals]);

  const handleEditInlineSteer = useStableCallback((executionId: string, node: string, text: string, replacement: string,
    userTurnOffset?: number, images?: ImageAttachment[], editedImages?: ImageAttachment[]) => {
    if (locked || readOnly || !onEditMessageSubmit || userTurnOffset === undefined) return false;
    return onEditMessageSubmit({ id: `execution-user-${executionId}-${userTurnOffset}`, role: "user", text,
      images, node, runId: state.runId, executionId, userTurnOffset }, replacement, undefined, editedImages);
  });
  const transcriptFor = useMemo(() => indexTranscriptSteers(index, turns, liveSteers), [index, turns, liveSteers]);
  const steersForExecution: SteersForExecution = (exec, expanded) => transcriptFor(exec, expanded, windows, loadingExecutionIds);
  function steerPresentation(steer: ChatMessage) {
    const receipt = index.receiptFor(steer);
    const id = steer.steerRequestId;
    const execution = steer.executionId ? executionById.get(steer.executionId) : undefined;
    const stopped = execution && index.stopped.has(execution.id);
    const running = execution?.status === "running" && !stopped;
    const queued = running && receipt?.status === "queued" && isPendingSteer(steer, windows);
    const target = queued && owner?.executionId === execution.id ? id : undefined;
    const uncertain = (!receipt && !!id) || (!running && (receipt?.status === "accepted" || receipt?.status === "queued"));
    return { queued, target, status: uncertain ? "unknown" : receipt?.status, error: receipt?.error };
  }
  // Buttons and keyboard shortcuts must address the same request, never matching text.
  function firstQueuedTarget() {
    if (plannerView) {
      return pendingPlannerSteers.find(row => row.status === "queued" && row.planningId === owner?.planningId)?.id;
    }
    for (const turn of turns) {
      if (!turn.executions.some(exec => exec.status === "running")) continue;
      for (const steer of turn.steerMessages ?? []) {
        const { target } = steerPresentation(steer);
        if (target) return target;
      }
    }
  }
  const queueAction = owner && onWithdrawMessages ? (selection?: QueuedMessageSelection) =>
    composerDrafts.queueAction(composerDraftKey, owner, requestId => onWithdrawMessages(owner, requestId, selection), selection) : undefined;
  const firstQueued = queueAction && firstQueuedTarget();
  function renderSteerBubble(steer: ChatMessage) {
    const { queued, target, status, error } = steerPresentation(steer);
    const label = status === "failed" ? (error ? t("提交失败：{0}", localizeError(error)) : t("提交失败"))
      : status === "unknown" ? t("送达状态未知；请检查对话后再重试")
      : status === "handled" ? t("已由扩展处理，未必进入对话")
      : status === "accepted" ? t("Agent 已接收，等待处理") : undefined;
    return <AnimatedUserTurn key={steer.id} id={steer.steerRequestId ? `msg-${steer.steerRequestId}` : steer.id}
      animateAppear={steer.animateAppear} className="chat-message-row user planner-follow-up queued-steer-message">
      <EditableUserBubble text={nodeInstructionText(steer.text)} timestamp={steer.timestamp} images={steer.images} files={steer.files}
        editing={editingMessage?.id === steer.id} draft={editPrefillText ?? ""} onDraftChange={onEditPrefillTextChange ?? (() => {})}
        onEdit={onEditMessage && !label && !readOnly && (selectedMerger || !steer.steerRequestId && steer.delivery !== "node_messaged") && !queued
          ? () => { setEditingTaskNode(""); onEditMessage(steer); } : undefined}
        deliveryLabel={status === "accepted" ? label : undefined}
        queued={queued}
        onQueueAction={target && queueAction ? action => queueAction({ id: target, action }) : undefined}
        onCancel={() => onCancelEditMessage?.()}
        onSend={(value, images) => onEditMessageSubmit ? onEditMessageSubmit(steer, value, undefined, images) : onSendMessage(value)}
        disabled={locked} versions={steer.versions} currentVersionIndex={steer.currentVersionIndex}
        onSwitchVersion={idx => onSwitchMessageVersion?.(steer, idx)} />
      {label && status !== "accepted" && <div className="planner-steer-state">{label}</div>}
    </AnimatedUserTurn>;
  }
  const handleSendMessageWithScroll = useCallback(async (val: string, options?: PromptBoxSubmitOptions) => {
    const requestId = options?.requestId || createUuid();
    const clearSubmitted = composerDrafts.captureSubmission(composerDraftKey);
    followSubmittedMessage();
    const text = nodeInstructionText(val);
    let marker: LiveSteerMarker | undefined;
    if (execution?.status === "running" && (text || options?.images?.length)) {
      const key = inlineSteerKey({ id: "", role: "user", text, delivery: "steered", executionId: execution.id, steerRequestId: requestId })!;
      const window = windows[execution.id];
      const afterOffset = window?.end ?? execution.outputBytes ?? 0;
      const occurrence = 1 + liveSteers.filter(item => item.executionId === execution.id && item.text === text &&
        item.afterOffset <= afterOffset && !liveSteerConsumed(item, window)).length;
      marker = { key, requestId, executionId: execution.id, text, afterOffset, occurrence, images: options?.images,
        files: options?.files?.map(file => ({ name: file.name, size: file.size, type: file.type })) };
      setLiveSteers(previous => [...previous.filter(item => item.key !== key), marker!]);
    }
    let accepted = false;
    try {
      accepted = (await onSendMessage(val, { ...options, requestId })) !== false;
      // A late acknowledgement cannot clear a newer draft or another view.
      if (accepted) clearSubmitted();
      return accepted;
    } finally {
      if (!accepted && marker) setLiveSteers(previous => previous.filter(item => item !== marker));
    }
  }, [onSendMessage, followSubmittedMessage, composerDrafts, composerDraftKey, execution, windows, liveSteers]);
  return {
    onPlannerQueueAction: plannerView && queueAction ? (id: string, action: QueuedMessageAction) => queueAction({ id, action }) : undefined,
    conversation: {
      handleInlineUserTurns, handleEditInlineSteer, canEditInlineSteer: !!onEditMessageSubmit && !readOnly,
      steersForExecution, renderSteerBubble,
      composerDrafts, composerDraftKey, handleSendMessageWithScroll,
      handleComposerChange(event: ChangeEvent<HTMLTextAreaElement>) {
        const text = event.target.value;
        if (text) composerDrafts.set(composerDraftKey, text);
        else composerDrafts.delete(composerDraftKey);
      },
      withdrawMessages: queueAction,
      sendQueuedMessage: firstQueued && queueAction ? () => queueAction({ id: firstQueued, action: "send" }) : undefined,
    },
  };
}
