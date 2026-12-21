import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { localizeError, t } from "../../../i18n";
import { useStableCallback } from "../../../hooks/useStableCallback";
import type { ChatMessage, Execution, ImageAttachment, Snapshot } from "../../../types";
import type { PromptBoxSubmitOptions } from "../../ui/chatgpt-prompt-input";
import type { PlannerSteerRow } from "../../../services/plannerSteers";
import type { ComposerDrafts, QueuedMessageAction, QueuedMessageSelection, RecalledMessage } from "../../../services/composerDrafts";
import type { ConversationTurnShape } from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { indexTranscriptSteers, type SteersForExecution } from "../../../features/workbench/selectors/transcriptSteers";
import { AnimatedUserTurn } from "../../AnimatedUserTurn";
import { createUuid } from "../../../lib/uuid";
import { inlineSteerKey, nodeInstructionText, steerRollbackKey } from "../../../lib/steerDelivery";
import {
  projectLiveSteerWithdrawals, isPendingSteer, isUncommittedSteer, liveSteerConsumed,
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
  onWithdrawMessages?: (node: string | undefined, requestId: string, queued?: QueuedMessageSelection) => Promise<RecalledMessage[]>;
  onRollbackSteers?: (keys: string[]) => void;
}

interface Options extends MessageActions, SteerActions {
  state: Snapshot;
  sourceEvents: Snapshot["events"];
  index: ExecutionEventIndex;
  allExecutions: Execution[];
  turns: ConversationTurnShape[];
  pendingPlannerSteers: PlannerSteerRow[];
  plannerView: boolean;
  selected: string;
  selectedMerger?: Execution;
  targetNode?: string;
  withdrawalNode?: string;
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

export function useSteerPresentation({ state, sourceEvents, index, allExecutions, turns,
  selected, selectedMerger, targetNode, withdrawalNode, pendingPlannerSteers, plannerView, locked, loadingExecutionIds,
  composerDrafts, followSubmittedMessage, setEditingTaskNode, editingMessage, editPrefillText, onEditPrefillTextChange,
  onEditMessage, onCancelEditMessage, onEditMessageSubmit, onSwitchMessageVersion, onSendMessage,
  onWithdrawMessages, onRollbackSteers }: Options) {
  const { windows, handleInlineUserTurns } = useInlineTurns(`${state.runId}\u0000${selected}`);
  const [liveSteers, setLiveSteers] = useState<LiveSteerMarker[]>([]);
  const [composerEpoch, setComposerEpoch] = useState(0);
  const composerDraftKey = JSON.stringify([selected, selectedMerger?.id ?? ""]);
  const readOnly = selectedMerger?.status === "completed";
  const executionById = useMemo(() => new Map(allExecutions.map(exec => [exec.id, exec])), [allExecutions]);
  const previousWithdrawals = useRef({ runId: state.runId, removed: new Set<number>() });
  useEffect(() => {
    const previous = previousWithdrawals.current;
    const removed = new Set(sourceEvents.filter(event => event.type === "steers_withdrawn").flatMap(event => event.message_sequences ?? []));
    if (previous.runId !== state.runId) setLiveSteers([]);
    else if ([...removed].some(sequence => !previous.removed.has(sequence))) {
      setLiveSteers(markers => projectLiveSteerWithdrawals(markers, sourceEvents, previous.removed));
    }
    previousWithdrawals.current = { runId: state.runId, removed };
  }, [state.runId, sourceEvents]);

  const handleEditInlineSteer = useStableCallback((executionId: string, node: string, text: string, replacement: string,
    userTurnOffset?: number, images?: ImageAttachment[], editedImages?: ImageAttachment[]) => {
    if (locked || readOnly || !onEditMessageSubmit || userTurnOffset === undefined) return false;
    return onEditMessageSubmit({ id: `execution-user-${executionId}-${userTurnOffset}`, role: "user", text,
      images, node, runId: state.runId, executionId, userTurnOffset }, replacement, undefined, editedImages);
  });
  const transcriptFor = useMemo(() => indexTranscriptSteers(index, turns, liveSteers), [index, turns, liveSteers]);
  const steersForExecution: SteersForExecution = (exec, expanded) => transcriptFor(exec, expanded, windows, loadingExecutionIds);
  function queuedSteerTarget(steer: ChatMessage) {
    const receipt = index.receiptFor(steer);
    if (receipt && receipt.status !== "queued") return;
    const id = steer.steerRequestId;
    const execution = steer.executionId && executionById.get(steer.executionId);
    if (!id || !execution || execution.status !== "running") return;
    const window = windows[execution.id];
    if (window?.turns?.some(turn => turn.requestId === id) || Object.hasOwn(window?.steerOffsets ?? {}, id)) return;
    const live = liveSteers.find(item => item.executionId === execution.id && item.requestId === id);
    if (window?.steerOffsetsAuthoritative || (live ? !liveSteerConsumed(live, window) : isPendingSteer(steer, windows))) {
      return { id, node: execution.node };
    }
  }
  // Buttons and keyboard shortcuts must address the same request, never matching text.
  function firstQueuedTarget() {
    if (plannerView) {
      const row = pendingPlannerSteers.find(row => row.status === "queued");
      return row && { id: row.id, node: undefined };
    }
    for (const turn of turns) {
      if (!turn.executions.some(exec => exec.status === "running")) continue;
      for (const steer of turn.steerMessages ?? []) {
        const target = queuedSteerTarget(steer);
        if (target) return target;
      }
    }
  }
  const firstQueued = onWithdrawMessages && firstQueuedTarget();
  async function actOnQueuedMessage(node: string | undefined, id: string, action: QueuedMessageAction) {
    if (!onWithdrawMessages) return;
    const selection = { id, action };
    await composerDrafts.queueAction(composerDraftKey, requestId => onWithdrawMessages(node, requestId, selection), selection);
  }
  function renderSteerBubble(steer: ChatMessage) {
    const queued = queuedSteerTarget(steer);
    const receipt = index.receiptFor(steer);
    const running = steer.executionId && executionById.get(steer.executionId)?.status === "running";
    const status = !running && (receipt?.status === "accepted" || receipt?.status === "queued") ? "unknown" : receipt?.status;
    const label = status === "failed" ? (receipt?.error ? t("提交失败：{0}", localizeError(receipt.error)) : t("提交失败"))
      : status === "unknown" ? t("送达状态未知；请检查对话后再重试")
      : status === "handled" ? t("已由扩展处理，未必进入对话")
      : status === "accepted" ? t("Agent 已接收，等待处理") : undefined;
    const uncommitted = isUncommittedSteer(steer, windows);
    return <AnimatedUserTurn key={steer.id} id={steer.steerRequestId ? `msg-${steer.steerRequestId}` : steer.id}
      animateAppear={steer.animateAppear} className="chat-message-row user planner-follow-up queued-steer-message">
      <EditableUserBubble text={nodeInstructionText(steer.text)} timestamp={steer.timestamp} images={steer.images} files={steer.files}
        editing={editingMessage?.id === steer.id} draft={editPrefillText ?? ""} onDraftChange={onEditPrefillTextChange ?? (() => {})}
        onEdit={onEditMessage && !label && !readOnly && (selectedMerger || steer.delivery !== "node_messaged") && !(running && uncommitted)
          ? () => { setEditingTaskNode(""); onEditMessage(steer); } : undefined}
        deliveryLabel={status === "accepted" ? label : undefined}
        queued={!label && status !== "consumed" && Boolean(queued || uncommitted)}
        onQueueAction={queued && onWithdrawMessages ? action => actOnQueuedMessage(queued.node, queued.id, action) : undefined}
        onCancel={() => onCancelEditMessage?.()}
        onSend={(value, images) => onEditMessageSubmit ? onEditMessageSubmit(steer, value, undefined, images) : onSendMessage(value)}
        disabled={locked} versions={steer.versions} currentVersionIndex={steer.currentVersionIndex}
        onSwitchVersion={idx => onSwitchMessageVersion?.(steer, idx)} />
      {label && status !== "accepted" && <div className="planner-steer-state">{label}</div>}
    </AnimatedUserTurn>;
  }
  function restoreUncommittedSteerDrafts(node?: string) {
    // A collapsed historical attempt can look unread just because it is unmounted.
    const unread = turns.flatMap(turn => turn.steerMessages ?? []).filter(message => {
      const receipt = index.receiptFor(message);
      const exec = message.executionId && executionById.get(message.executionId);
      return (!receipt || receipt.status === "queued") && exec && exec.status === "running" &&
        (!node || exec.node === node) && isUncommittedSteer(message, windows);
    });
    if (!unread.length) return;
    const keys = unread.map(steerRollbackKey).filter((key): key is string => !!key);
    if (keys.length) onRollbackSteers?.(keys);
    const editingKey = editingMessage && steerRollbackKey(editingMessage);
    if (editingKey && keys.includes(editingKey)) onCancelEditMessage?.();
    const restored = unread.map(message => nodeInstructionText(message.text)).filter(Boolean).join("\n\n");
    if (!restored) return;
    const existing = (composerDrafts.get(composerDraftKey) ?? "").trim();
    composerDrafts.set(composerDraftKey, existing ? `${existing}\n\n${restored}` : restored);
    setComposerEpoch(epoch => epoch + 1);
  }
  const handleSendMessageWithScroll = useCallback(async (val: string, options?: PromptBoxSubmitOptions) => {
    const requestId = options?.requestId || createUuid();
    const submittedDraft = composerDrafts.get(composerDraftKey);
    const submittedImages = composerDrafts.recall(composerDraftKey).images;
    followSubmittedMessage();
    const execution = selectedMerger ? (selectedMerger.status === "running" ? selectedMerger : undefined)
      : [...state.executions].reverse().find(item => item.node === targetNode && item.status === "running");
    const text = nodeInstructionText(val);
    let marker: LiveSteerMarker | undefined;
    if (execution && (text || options?.images?.length)) {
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
      if (accepted) composerDrafts.clearSubmitted(composerDraftKey, submittedDraft, submittedImages);
      return accepted;
    } finally {
      if (!accepted && marker) setLiveSteers(previous => previous.filter(item => item !== marker));
    }
  }, [onSendMessage, followSubmittedMessage, composerDrafts, composerDraftKey, state.executions, targetNode, selectedMerger, windows, liveSteers]);
  return {
    onPlannerQueueAction: onWithdrawMessages ? (id: string, action: QueuedMessageAction) => actOnQueuedMessage(undefined, id, action) : undefined,
    conversation: {
      handleInlineUserTurns, handleEditInlineSteer, canEditInlineSteer: !!onEditMessageSubmit && !readOnly,
      steersForExecution, renderSteerBubble, restoreUncommittedSteerDrafts,
      composerDrafts, composerDraftKey, composerKey: `${composerDraftKey}:${composerEpoch}`, handleSendMessageWithScroll,
      handleComposerChange(event: ChangeEvent<HTMLTextAreaElement>) {
        const text = event.target.value;
        if (text) composerDrafts.set(composerDraftKey, text);
        else composerDrafts.delete(composerDraftKey);
      },
      withdrawMessages: onWithdrawMessages ? (id: string) => onWithdrawMessages(withdrawalNode, id) : undefined,
      sendQueuedMessage: firstQueued ? () => actOnQueuedMessage(firstQueued.node, firstQueued.id, "send") : undefined,
    },
  };
}
