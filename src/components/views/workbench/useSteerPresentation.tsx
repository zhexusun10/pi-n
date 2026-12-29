import type { EditSession } from "../../../features/conversation/application/editSession";
import type { EditMessage, SubmitMessage } from "../../../features/conversation/application/submission";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { steerLabel } from "./workbenchLabels";
import type { ChatMessage, Execution, Snapshot } from "../../../types";
import type { PlannerSteerRow } from "../../../services/plannerSteers";
import { liveQueue, type ComposerDestination } from "../../../features/conversation/domain/composerTarget";
import { ComposerDrafts, type QueueOwner, type QueuedMessageAction, type QueuedMessageSelection, type RecalledMessage } from "../../../services/composerDrafts";
import type { ConversationTurnShape } from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";
import { indexTranscriptSteers, type SteersForExecution } from "../../../features/workbench/selectors/transcriptSteers";
import { AnimatedUserTurn } from "../../AnimatedUserTurn";
import { requestKey } from "../../../lib/steerRecords";
import {
  type ExecutionWithdrawals, projectLiveSteerWithdrawals,
  type InlineUserTurnWindow, type LiveSteerMarker,
} from "../../../lib/pendingSteers";
import { EditableUserBubble } from "../ChatBubbles";

export interface EditActions {
  editingMessage?: EditSession | null;
  editPrefillText?: string;
  onEditPrefillTextChange?: (text: string) => void;
  onEditMessage?: (message: ChatMessage) => void;
  onCancelEditMessage?: () => void;
  onEditMessageSubmit?: EditMessage;
  onSwitchMessageVersion?: (message: ChatMessage, targetIndex: number) => void;
}

export interface MessageActions extends EditActions {
  onSendMessage: SubmitMessage;
}

export interface SteerActions {
  onWithdrawMessages?: (owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) => Promise<RecalledMessage[]>;
}

interface Options extends MessageActions, SteerActions {
  state: Snapshot;
  withdrawals: ExecutionWithdrawals;
  index: ExecutionEventIndex;
  turns: ConversationTurnShape[];
  pendingPlannerSteers: PlannerSteerRow[];
  destination: ComposerDestination | null;
  selected: string;
  selectedMerger?: Execution;
  locked: boolean;
  composerDrafts: ComposerDrafts;
  loadingExecutionIds: ReadonlySet<string>;
  cancelTaskEdit: () => void;
}

type Windows = Record<string, InlineUserTurnWindow>;
const EMPTY_WINDOWS: Windows = {};

// A child can report during layout, before the parent's switch effect. Key
// reports by view rather than clearing the first report on every remount.
function useInlineTurns(view: string) {
  const [report, setReport] = useState({ view, windows: EMPTY_WINDOWS });
  const handleInlineUserTurns = useCallback((execId: string, window: InlineUserTurnWindow) => {
    const { start, steerOffsets, steerOffsetsAuthoritative, visibleRequests } = window;
    setReport(prev => {
      const windows = prev.view === view ? prev.windows : EMPTY_WINDOWS;
      const previous = windows[execId];
      const sameOffsets = previous?.steerOffsets === steerOffsets || (
        !!previous?.steerOffsets && !!steerOffsets &&
        Object.keys(previous.steerOffsets).length === Object.keys(steerOffsets).length &&
        Object.entries(steerOffsets).every(([key, value]) => previous.steerOffsets?.[key] === value)
      );
      return previous && previous.start === start &&
        previous.steerOffsetsAuthoritative === steerOffsetsAuthoritative && sameOffsets &&
        previous.visibleRequests.size === visibleRequests.size &&
        [...visibleRequests].every(id => previous.visibleRequests.has(id))
        ? prev : { view, windows: { ...windows, [execId]: window } };
    });
  }, [view]);
  return { windows: report.view === view ? report.windows : EMPTY_WINDOWS, handleInlineUserTurns };
}

export function useSteerPresentation({ state, withdrawals, index, turns,
  selected, selectedMerger, destination, pendingPlannerSteers, locked, loadingExecutionIds,
  composerDrafts, cancelTaskEdit, editingMessage, editPrefillText, onEditPrefillTextChange,
  onEditMessage, onCancelEditMessage, onEditMessageSubmit, onSwitchMessageVersion, onSendMessage,
  onWithdrawMessages }: Options) {
  const { windows, handleInlineUserTurns } = useInlineTurns(`${state.runId}\u0000${selected}`);
  const [liveSteers, setLiveSteers] = useState<LiveSteerMarker[]>([]);
  const composerDraftKey = ComposerDrafts.viewKey(selected, selectedMerger?.id);
  const readOnly = selectedMerger?.status === "completed";
  const owner = liveQueue(destination);
  const previousWithdrawals = useRef<{ runId: string; removed: ReadonlySet<number> }>({ runId: state.runId, removed: new Set() });
  useEffect(() => {
    const previous = previousWithdrawals.current;
    const { removed } = withdrawals;
    if (previous.runId !== state.runId) setLiveSteers([]);
    else if ([...removed].some(sequence => !previous.removed.has(sequence))) {
      setLiveSteers(markers => projectLiveSteerWithdrawals(markers, withdrawals));
    }
    previousWithdrawals.current = { runId: state.runId, removed };
  }, [state.runId, withdrawals]);

  const transcriptFor = useMemo(() => indexTranscriptSteers(index, turns, liveSteers), [index, turns, liveSteers]);
  const steersForExecution: SteersForExecution = (exec, expanded) => transcriptFor(exec, expanded, windows, loadingExecutionIds);
  function steerPresentation(steer: ChatMessage) {
    const delivery = index.deliveryFor(steer);
    const id = steer.steerRequestId;
    const status = delivery?.display;
    // The pane can route a granted action only to its captured writer.
    // Transcript windows control placement, never delivery or permissions.
    const queued = status === "queued" && !!owner?.executionId && owner.executionId === steer.executionId;
    return { queued, target: queued ? id : undefined, status, error: delivery?.receipt?.error };
  }
  // Buttons and keyboard shortcuts must address the same request, never matching text.
  function firstQueuedTarget() {
    if (owner?.planningId) {
      return pendingPlannerSteers.find(row => row.status === "queued" && row.planningId === owner.planningId)?.id;
    }
    const executionId = owner?.executionId;
    if (!executionId) return;
    for (const turn of turns) {
      if (!turn.executions.some(exec => exec.id === executionId)) continue;
      for (const steer of turn.steerMessages ?? []) {
        const { target } = steerPresentation(steer);
        // The shortcut targets a rendered queue button, not an inline
        // transcript row. The page can paint before the next Run snapshot.
        if (target && !windows[executionId]?.visibleRequests.has(target)) return target;
      }
    }
  }
  const queueAction = owner && onWithdrawMessages ? (selection?: QueuedMessageSelection) =>
    composerDrafts.queueAction(composerDraftKey, owner, requestId => onWithdrawMessages(owner, requestId, selection), selection) : undefined;
  const firstQueued = queueAction && firstQueuedTarget();
  function renderSteerBubble(steer: ChatMessage) {
    const { queued, target, status, error } = steerPresentation(steer);
    const label = steerLabel("execution", status, error);
    // No label is not permission to edit an unconfirmed request.
    const editable = steer.steerRequestId ? selectedMerger && status === "consumed" : steer.delivery !== "node_messaged";
    return <AnimatedUserTurn key={steer.id} id={steer.steerRequestId ? `msg-${steer.steerRequestId}` : steer.id}
      animateAppear={steer.animateAppear} className="chat-message-row user planner-follow-up queued-steer-message">
      <EditableUserBubble text={steer.text.trim()} timestamp={steer.timestamp} images={steer.images} files={steer.files}
        editSession={editingMessage} editing={editingMessage?.message.id === steer.id} draft={editPrefillText ?? ""} onDraftChange={onEditPrefillTextChange ?? (() => {})}
        onEdit={onEditMessageSubmit && onEditMessage && editable && !readOnly
          ? () => { cancelTaskEdit(); onEditMessage(steer); } : undefined}
        deliveryLabel={status === "accepted" ? label : undefined}
        queued={queued}
        onQueueAction={target && queueAction ? action => queueAction({ id: target, action }) : undefined}
        onCancel={() => onCancelEditMessage?.()}
        onSend={(value, edit) => onEditMessageSubmit ? onEditMessageSubmit(steer, value, edit) : false}
        disabled={locked} versions={steer.versions} currentVersionIndex={steer.currentVersionIndex}
        onSwitchVersion={idx => onSwitchMessageVersion?.(steer, idx)} />
      {label && status !== "accepted" && <div className="planner-steer-state">{label}</div>}
    </AnimatedUserTurn>;
  }
  const submitComposerMessage = useCallback<SubmitMessage>(async (val, options) => {
    const { requestId, cursor } = options;
    const destination = cursor?.destination;
    if (!requestId || !destination) return false;
    const text = val.trim();
    let marker: LiveSteerMarker | undefined;
    if (destination.kind === "steer" && (text || options.images?.length)) {
      const { executionId } = destination.target;
      const key = requestKey(executionId, requestId);
      marker = { key, requestId, executionId, text, images: options.images,
        files: options.files?.map(file => ({ name: file.name, size: file.size, type: file.type })) };
      setLiveSteers(previous => [...previous.filter(item => item.key !== key), marker!]);
    }
    let accepted = false;
    try {
      accepted = (await onSendMessage(val, options)) !== false;
      return accepted;
    } finally {
      if (!accepted && marker) setLiveSteers(previous => previous.filter(item => item !== marker));
    }
  }, [onSendMessage]);
  return {
    onPlannerQueueAction: owner?.planningId && queueAction ? (id: string, action: QueuedMessageAction) => queueAction({ id, action }) : undefined,
    conversation: {
      handleInlineUserTurns,
      steersForExecution, renderSteerBubble,
      composerDrafts, composerDraftKey, destination, submitComposerMessage,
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
