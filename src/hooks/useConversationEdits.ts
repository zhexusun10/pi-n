import { t } from "../i18n";
import type { Dispatch, SetStateAction } from "react";
import { useStableCallback } from "./useStableCallback";
import type { Snapshot, PlanRouteType, ChatMessage, GraphEvent, ImageAttachment } from "../types";
import type { conversationCursor } from "../features/conversation/domain/composerTarget";
import type { EditSession } from "../features/conversation/application/editSession";
import { assertOpeningUnchanged, mergerEditTarget } from "../features/conversation/application/editTarget";
import { editContent } from "../features/conversation/application/editContent";
import type { MessageEdit } from "../features/conversation/application/submission";
import { deliverExecutionInput, executionSubmission } from "../features/conversation/application/executionDelivery";
import { readConfirmedRun } from "../features/conversation/application/runPublication";
import type { RunReceipts } from "../features/conversation/useRunReceipts";
import type { ConversationPort } from "../services/conversationCommands";
import {
  branchEditedMessageEntries, editedMessage, sessionEntriesAfterNodeEdit,
} from "../services/conversationBranch";
import { latestMergerFor } from "../lib/graphNodeIdentity";
import { directStopTarget } from "../services/runControls";
import { sameVisit, captureDecision, runPermissions, capabilityReason } from "../lib/runCapabilities";

import type { OpeningOptions } from "../features/conversation/application/openingLifecycle";
import type { StartDirect } from "../features/direct/application/launch";
import type { StartPlanner } from "../features/planner/application/launch";

// Only the server knows whether the reserved writer has claimed this cut.
function pendingPlannerEdit(state: Snapshot) {
  const pending = state.plannerHistory?.pendingEditSequence;
  if (pending === undefined || !Number.isSafeInteger(pending) || pending <= 0 || !state.eventCursor || pending > state.eventCursor) return;
  return state.events.find(event => event.sequence === pending && event.type === "planner_conversation_edited" &&
    !!event.planner_cut?.replacement?.request_id);
}

interface ConversationEditsOptions extends Pick<RunReceipts, "publishRunReceipt" | "resumeAcceptedConversation"> {
  connection: AbortSignal;
  conversation: Pick<ConversationPort, "editNode" | "editPlanner" | "control" | "snapshotForRun">;
  state: Snapshot;
  routeType: PlanRouteType;
  ownsEdit: (session: EditSession, cursor: ReturnType<typeof conversationCursor>) => boolean;
  setSelectedMergerId: (id: string) => void;
  sessionEntries: ChatMessage[];
  effectiveMessages: ChatMessage[];
  setSessionEntries: Dispatch<SetStateAction<ChatMessage[]>>;
  setGoal: (goal: string) => void;
  setError: (error: string) => void;
  cancelEdit: (session?: EditSession) => void;
  startPlanGoal: StartPlanner;
  startDirect: StartDirect;
  run: (work: () => Promise<boolean | void>) => Promise<boolean>;
  requireRepository: (repository: string) => Promise<void>;
  repository: string;
  repositoryBlocked: boolean;
  repositoryError?: string | null;
  isBootstrapReady: boolean;
  plannerRunning: boolean;
  active: boolean;
  foregroundGeneration: { readonly current: number };
}

/** Branch a durable turn and project its replacement into its owning conversation. */
export function useConversationEdits({
  conversation, connection, state, routeType, ownsEdit, setSelectedMergerId, sessionEntries, effectiveMessages,
  setSessionEntries, setGoal, setError, cancelEdit, startPlanGoal, startDirect, run, requireRepository, repository,
  repositoryBlocked, repositoryError, isBootstrapReady, plannerRunning, active, foregroundGeneration,
  publishRunReceipt, resumeAcceptedConversation,
}: ConversationEditsOptions) {
  const stillOwns = useStableCallback(ownsEdit);
  // A poll can revoke editing while the repository is being checked.
  const canEditPlanner = useStableCallback(() => {
    const action = runPermissions(state).editPlanner;
    const restriction = capabilityReason(action);
    if (restriction) setError(restriction);
    return action.allowed;
  });
  const visit = foregroundGeneration.current;
  const source = captureDecision(state, visit);
  const pending = routeType === "graph" && !plannerRunning && source ? pendingPlannerEdit(state) : undefined;
  // Retry the saved input by sequence, never by repeating the edit or
  // reconstructing images from an optimistic row in this window.
  const retryPlannerReplacement = pending && typeof pending.instruction === "string" ? () => {
    const text = pending.instruction!;
    if (visit !== foregroundGeneration.current) return;
    startPlanGoal({ goal: text, source, options: { displayText: text, literalSlash: pending.literal_slash },
      target: { kind: "replacement", runId: state.runId, editSequence: pending.sequence },
      editedMessage: {
        id: pending.first_turn ? "msg-initial-goal" : `planner-edit-${pending.sequence}`,
        role: "user", text, runId: state.runId, timestamp: pending.timestamp,
      } });
  } : undefined;

  const handleEditMessageSubmit = useStableCallback(async (
    row: ChatMessage,
    newText: string,
    edit: MessageEdit,
  ) => {
    const { cursor, session } = edit;
    if (!cursor || !session || cursor.generation !== foregroundGeneration.current ||
        session.generation !== cursor.generation || edit.isCurrent?.() === false) return false;
    const localOpening = session.target.kind === "fresh" && !session.runId && !state.runId;
    if (!localOpening && (!cursor.recoverySequence || !session.branchSequence ||
        !sameVisit(cursor.source, state, foregroundGeneration.current))) return false;
    if (!stillOwns(session, cursor)) return false;
    const { runId, branchSequence, message: targetMsg, target: bound, opening: isInitialGoal } = session;
    if (runId !== state.runId || cursor.runId !== runId || row.id !== targetMsg.id ||
        session.routeType !== routeType || (targetMsg.runId && targetMsg.runId !== runId)) return false;
    const closeEditor = () => cancelEdit(session);
    // Editing branches a durable Pi session before starting the replacement
    // turn. Never branch before settings/bootstrap are ready, or the edited
    // turn can be cut without a replacement ever being sent.
    if (!isBootstrapReady) {
      setError(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
      return false;
    }
    const generation = foregroundGeneration.current;
    const isCurrent = () => generation === foregroundGeneration.current;
    const requireEditRepository = async () => {
      await requireRepository(state.config?.repository || repository);
      return isCurrent() && stillOwns(session, cursor) && edit.isCurrent?.() !== false;
    };
    const acceptReceipt = (snapshot: Snapshot) => publishRunReceipt(snapshot, { runId, generation }).current();
    const finishAcceptedEdit = async (receipt: Snapshot, merger?: { id: string }) => {
      // The accepted branch is durable even if resuming it later fails.
      closeEditor();
      const snapshot = await resumeAcceptedConversation(receipt, generation, { runId, recoverySequence: cursor.recoverySequence! }, cursor.resume);
      if (!isCurrent()) return false;
      if (merger && stillOwns(session, cursor)) {
        const next = latestMergerFor(snapshot, merger.id);
        if (next?.id === merger.id) setSelectedMergerId(next.id);
      }
      return true;
    };
    const reportEditError = (error: unknown) => {
      if (isCurrent() && stillOwns(session, cursor) && edit.isCurrent?.() !== false) setError(String(error));
      return false;
    };
    const { original, instruction, body, images, files } = editContent(targetMsg, newText, edit);
    if (!instruction && !images?.length) return false;
    if (repositoryBlocked) {
      setError(repositoryError || t("正在确认项目绑定，请稍后重试。"));
      return false;
    }
    const isMergerMessage = bound.kind === "merger";

    if (bound.kind === "planner" && !canEditPlanner()) return false;
    if (!isMergerMessage && state.workbench?.blocksEdits) {
      setError(t("发布期间不能修改消息，请等待发布结束或处理发布失败。"));
      return false;
    }

    if (plannerRunning && !targetMsg.node && routeType !== "serial") {
      setError(t("请先停止或等待正在运行的 Planner 完成，再修改历史消息。"));
      return false;
    }

    const replacement = { text: instruction, files, images };
    const branch = (entries = sessionEntries) => branchEditedMessageEntries(entries, targetMsg, replacement);
    const opening = (receipt?: GraphEvent): ChatMessage => ({
      ...editedMessage(targetMsg, replacement, receipt),
      id: "msg-initial-goal", role: "user", parentId: null, node: undefined, runId,
    });

    try {
      // A Merger accepts the same commands and receipts as the composer. A
      // continuation supplies its own opening, so only a steer adds a local row.
      if (bound.kind === "unavailable") throw bound.cause;
      if (bound.kind === "unstarted") return false;
      if (bound.kind === "merger") {
        const destination = mergerEditTarget(state, edit, bound.node, bound.executionId);
        const { target } = destination;
        const row = branch(sessionEntries.length ? sessionEntries : effectiveMessages).updatedMsg;
        const submission = executionSubmission(row, destination, edit.requestId);
        return await run(async () => {
          if (!await requireEditRepository()) return false;
          const delivery = await deliverExecutionInput(conversation, destination, submission,
            { literalSlash: instruction.startsWith("/") || undefined });
          if (delivery.outcome === "unknown") return reportEditError(t("请刷新对话以查看最新内容。"));
          if (delivery.outcome === "rejected") return reportEditError(delivery.message);
          const { receipt, sent } = delivery;
          if (!acceptReceipt(receipt)) return false;
          const latest = latestMergerFor(receipt, target.executionId);
          const running = destination.kind === "steer";
          const acceptedId = running ? target.executionId : sent?.execution_id;
          if (acceptedId && latest?.id !== acceptedId) {
            closeEditor();
            return true;
          }
          if (running) setSessionEntries(prev => [...(prev.length ? prev : effectiveMessages), submission]);
          return finishAcceptedEdit(receipt, !running && latest?.id !== target.executionId ? latest : undefined);
        });
      }

      const node = bound.kind === "node" ? bound.selector.node : undefined;
      if (branchSequence && isInitialGoal) assertOpeningUnchanged(state, branchSequence, node);

      // An unadmitted opening has no durable turn to branch. Only a fresh
      // launch may replace the visible draft, after its own preflight passes.
      if (bound.kind === "fresh") {
        if ((routeType === "graph" && !!runId && state.planningId) ||
            (state.planType === "serial" && state.eventCursor)) {
          throw new Error(t("执行记录与请求不匹配"));
        }
        if (runId && active) {
          const stop = routeType === "serial" ? directStopTarget(state) : {};
          if (!stop) return false;
          await conversation.control("stop", { runId, ...stop });
          if (!isCurrent() || !stillOwns(session, cursor) || edit.isCurrent?.() === false) return false;
        }
        const input = { goal: instruction, options: { displayText: instruction, files, images,
          literalSlash: instruction.startsWith("/") || undefined }, editedMessage: {
            id: "msg-initial-goal", parentId: null, role: "user" as const, ...replacement, timestamp: Date.now(),
          } };
        const launch = routeType === "graph"
          ? startPlanGoal({ ...input, target: { kind: "new", mode: "graph" } })
          : startDirect(input);
        if (!launch.accepted) return false;
        closeEditor();
        return true;
      }

      if (!branchSequence) return false;
      if (bound.kind === "planner") {
        if (routeType !== "graph" || !runId) throw new Error(t("当前没有可回退的 Planner 会话。"));
        if (!await requireEditRepository() || !canEditPlanner()) return false;
        const input = { runId, branchSequence, requestId: edit.requestId, oldText: original, instruction, images,
          messageTimestamp: targetMsg.piMessageTimestamp, plannerSteerId: targetMsg.plannerSteerId };
        const source = targetMsg.plannerSource;
        const snapshot = await conversation.editPlanner(source ? { ...input, ...source } : input);
        const latest = acceptReceipt(snapshot);
        if (!latest) return false;
        const receipt = pendingPlannerEdit(snapshot);
        // A later projection can already refer to another client's same-text edit.
        if (!receipt || receipt.planner_cut?.replacement.request_id !== edit.requestId || receipt.sequence <= branchSequence ||
            receipt.instruction !== instruction.trim()) {
          throw new Error(t("执行记录与请求不匹配"));
        }

        // The cut was accepted, but another client may have already claimed
        // or replaced it. Do not reinstall that old input or launch it again.
        if (pendingPlannerEdit(latest)?.sequence !== receipt.sequence) {
          closeEditor();
          return true;
        }

        // The durable selector belongs to the cut only. Install it once so
        // a preflight retry cannot overwrite newer local work.
        let edited: ChatMessage;
        if (receipt.first_turn ?? isInitialGoal) {
          edited = opening(receipt);
          setSessionEntries([edited]);
          setGoal(body);
        } else {
          const { updatedMsg, previousEntries } = branch();
          edited = updatedMsg;
          setSessionEntries(bound.durable ? previousEntries : [...previousEntries, edited]);
        }
        const options: OpeningOptions = { displayText: instruction, files, images };
        if (instruction.trimStart().startsWith("/")) options.literalSlash = receipt.literal_slash !== false;
        if (isCurrent()) startPlanGoal({ goal: instruction, source: captureDecision(snapshot, generation), options, editedMessage: edited,
          target: { kind: "replacement", runId, editSequence: receipt.sequence } });
        closeEditor();
        return true;
      }

      const target = bound.selector;
      const preEditIds = new Set(sessionEntries.map(entry => entry.id));
      return await run(async () => {
        if (!await requireEditRepository()) return false;
        // The locked branch check makes this the first edit of this target
        // after the observed cursor. A receipt read-back can include later
        // edits: never attach this draft to the last one or resume it.
        const findEdit = (view: Snapshot) => view.events.find(event => event.sequence > branchSequence && event.target === target.node &&
          (target.pendingSequence === undefined ? event.type === "conversation_edited"
            : event.type === "invalidated" && event.replaces_sequence === target.pendingSequence));
        const snapshot = await conversation.editNode({ runId, branchSequence, ...target, instruction, images })
          .catch(async error => {
            if (!isCurrent() || !stillOwns(session, cursor)) throw error;
            const view = await readConfirmedRun(error, conversation, runId, connection);
            if (findEdit(view)?.instruction !== instruction.trim()) throw error;
            return view;
          });
        const latest = acceptReceipt(snapshot);
        if (!latest) return false;
        const receipt = findEdit(snapshot);
        if (receipt && latest.executionHistory?.removedInputSequences.includes(receipt.sequence)) {
          closeEditor();
          return true;
        }
        if (target.pendingSequence !== undefined) return finishAcceptedEdit(snapshot);
        if (isInitialGoal) {
          setGoal(body);
          setSessionEntries([opening(receipt)]);
        } else {
          const dropTargetNodeEntries = targetMsg.userTurnOffset !== undefined || edit.kind === "task";
          const updatedMsg = dropTargetNodeEntries ? undefined : branch().updatedMsg;
          setSessionEntries(entries => sessionEntriesAfterNodeEdit({
            entries, snapshot, receipt, targetMsg, updatedMsg, preEditIds, dropTargetNodeEntries,
          }));
        }
        return finishAcceptedEdit(snapshot);
      });
    } catch (error) { return reportEditError(error); }
  });

  return { handleEditMessageSubmit, retryPlannerReplacement };
}
