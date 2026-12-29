import { t } from "../i18n";
import { useCallback, type Dispatch, type SetStateAction } from "react";
import { useStableCallback } from "./useStableCallback";
import type { Snapshot, PlanRouteType, ChatMessage, ImageAttachment } from "../types";
import { conversationCursor } from "../features/conversation/domain/composerTarget";
import { openEditSession, type EditSession } from "../features/conversation/application/editSession";
import { assertOpeningUnchanged, mergerEditTarget } from "../features/conversation/application/editTarget";
import { editContent } from "../features/conversation/application/editContent";
import { submissionId, type MessageEdit } from "../features/conversation/application/submission";
import { deliverExecutionInput, executionSubmission } from "../features/conversation/application/executionDelivery";
import type { RunReceipts } from "../features/conversation/useRunReceipts";
import type { ConversationPort } from "../services/conversationCommands";
import {
  branchEditedMessageEntries, editedMessage, openingEdit,
  sessionEntriesAfterNodeEdit,
} from "../services/conversationBranch";
import { latestMergerFor } from "../lib/graphNodeIdentity";
import { directStopTarget } from "../services/runControls";
import { sameVisit, captureDecision, runPermissions, capabilityReason } from "../lib/runCapabilities";
import { withoutSteerIdentity } from "../lib/steerDelivery";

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

/** Branch a durable turn and project the selected version into its owning conversation. */
export function useConversationEdits({
  conversation, state, routeType, ownsEdit, setSelectedMergerId, sessionEntries, effectiveMessages,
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
    const content = editContent(targetMsg, newText, edit);
    if (!content) {
      setError(t("无法定位要切换的对话版本，请重新加载对话后重试。"));
      return false;
    }
    const { original, instruction, body, images, files } = content;
    if (!body && !images?.length) return false;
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
    const versionIndex = edit.kind === "version" ? edit.index : undefined;
    // Selecting an existing version activates a Pi tree branch. Never append
    // another version for this operation, even if the input is identical.
    const selectedVersion = versionIndex === undefined ? undefined
      : { ...withoutSteerIdentity(targetMsg), ...replacement, currentVersionIndex: versionIndex };
    const branch = (entries = sessionEntries) => branchEditedMessageEntries(entries, targetMsg, replacement);
    const opening = (snapshot: Snapshot, writer?: string): ChatMessage => ({
      ...editedMessage(targetMsg, replacement, openingEdit(snapshot.events,
        writer ? "conversation_edited" : "planner_conversation_edited"), writer),
      id: "msg-initial-goal", role: "user", parentId: null, node: undefined, runId,
    });
    const submit = (work: () => Promise<boolean>) => selectedVersion ? work() : run(work);

    try {
      // A Merger accepts the same commands and receipts as the composer. A
      // continuation supplies its own opening, so only a steer adds a local row.
      if (bound.kind === "unavailable") throw bound.cause;
      if (bound.kind === "unstarted") return false;
      if (bound.kind === "merger") {
        const destination = mergerEditTarget(state, edit, bound.node, bound.executionId);
        const { target } = destination;
        const row = selectedVersion ?? branch(sessionEntries.length ? sessionEntries : effectiveMessages).updatedMsg;
        const submission = executionSubmission(row, destination, edit.requestId);
        return await submit(async () => {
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
      if (branchSequence && isInitialGoal && !selectedVersion) assertOpeningUnchanged(state, branchSequence, node);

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
        const entry = editedMessage(targetMsg, replacement);
        const input = { goal: instruction, options: { displayText: instruction, files, images,
          literalSlash: instruction.startsWith("/") || undefined }, editedMessage: {
            id: "msg-initial-goal", parentId: null, role: "user" as const, ...replacement, timestamp: entry.timestamp,
            versions: entry.versions, currentVersionIndex: entry.currentVersionIndex,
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
          ...(selectedVersion ? { versionIndex }
            : { messageTimestamp: targetMsg.piMessageTimestamp, plannerSteerId: targetMsg.plannerSteerId }) };
        const source = !selectedVersion && targetMsg.plannerSource;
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
          edited = selectedVersion ?? opening(snapshot);
          setSessionEntries([edited]);
          setGoal(body);
        } else if (selectedVersion) {
          edited = selectedVersion;
          setSessionEntries(prev => {
            const index = prev.findIndex(entry => entry.id === targetMsg.id);
            return index >= 0 ? prev.slice(0, index) : effectiveMessages.slice(0, 1);
          });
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
      const previousEventSequence = state.events.at(-1)?.sequence;
      const preEditIds = new Set(sessionEntries.map(entry => entry.id));
      return await submit(async () => {
        if (!await requireEditRepository()) return false;
        const snapshot = await conversation.editNode({ runId, branchSequence, ...target, instruction, images });
        if (!acceptReceipt(snapshot)) return false;
        // Queue replacements are projected directly from their receipt. They
        // do not create a Pi branch or a selectable historical version.
        if (target.pendingSequence !== undefined) return finishAcceptedEdit(snapshot);
        if (isInitialGoal) setGoal(body);
        if (isInitialGoal && !selectedVersion) {
          setSessionEntries([opening(snapshot, target.executionId)]);
        } else {
          const dropTargetNodeEntries = !selectedVersion && (targetMsg.userTurnOffset !== undefined || edit.kind === "task");
          const updatedMsg = selectedVersion ?? (dropTargetNodeEntries ? undefined : branch().updatedMsg);
          setSessionEntries(entries => sessionEntriesAfterNodeEdit({
            entries, snapshot, targetNode: target.node, targetMsg, updatedMsg, previousEventSequence, preEditIds, dropTargetNodeEntries,
          }));
        }
        return finishAcceptedEdit(snapshot);
      });
    } catch (error) { return reportEditError(error); }
  });

  const handleSwitchMessageVersion = useCallback((message: ChatMessage, index: number) => {
    const version = message.versions?.[index];
    if (!version || index === message.currentVersionIndex) return;
    const execution = version.executionId
      ? (state.executions.find(item => item.id === version.executionId)
         ?? (state.mergers ?? []).find(item => item.id === version.executionId))
      : undefined;
    const row = { ...message, executionId: execution?.id ?? message.executionId };
    const session = openEditSession(state, routeType, row, null, effectiveMessages[0]?.id, "version", index, visit);
    void handleEditMessageSubmit(row, version.text,
      { kind: "version", index, session, ...submissionId(conversationCursor(state, null, visit)) });
  }, [handleEditMessageSubmit, state, routeType, effectiveMessages, visit]);

  return { handleEditMessageSubmit, handleSwitchMessageVersion, retryPlannerReplacement };
}
