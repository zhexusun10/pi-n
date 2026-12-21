import { t } from "../i18n";
import { useCallback, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Snapshot, PlanRouteType, PlanMode, ChatMessage, ImageAttachment, FileAttachment, ChatMessageVersion } from "../types";
import { parseMessageAttachmentsAndText } from "../utils/attachmentUtils";
import { extractLeadingAttachmentPrefix, prependAttachmentPrefix } from "../utils/attachmentPath";
import { runtimeService } from "../services/runtime";
import {
  branchEditedMessageEntries, executionIdForMessage,
  executionIdForVersion, nodeConversationExecutions, openingEditTime,
  sessionEntriesAfterNodeEdit,
} from "../services/conversationBranch";
import { newExecutionSteer, nodeInstructionText, withoutSteerIdentity } from "../lib/steerDelivery";
import { selectedMergerNode } from "../lib/graphNodeIdentity";
import { createUuid } from "../lib/uuid";

type PlannerInput = { displayText?: string; files?: FileAttachment[]; images?: ImageAttachment[]; literalSlash?: boolean };

interface PlannerReplacement {
  runId: string;
  generation: number;
  planningId: Snapshot["planningId"];
  goal: string;
  options: PlannerInput;
  edited: ChatMessage;
  editSequence: number;
}

interface ConversationEditsOptions {
  state: Snapshot;
  routeType: PlanRouteType;
  selected: string;
  selectedMergerId: string;
  setSelectedMergerId: (id: string) => void;
  sessionEntries: ChatMessage[];
  effectiveMessages: ChatMessage[];
  setSessionEntries: Dispatch<SetStateAction<ChatMessage[]>>;
  setGoal: (goal: string) => void;
  setError: (error: string) => void;
  cancelEdit: () => void;
  startPlanGoal: (goal: string, options: PlannerInput, mode: PlanMode, runId?: string, fresh?: boolean, edited?: ChatMessage) =>
    { accepted: boolean; completion: Promise<boolean> };
  run: (work: () => Promise<boolean | void>) => Promise<boolean>;
  requireRepository: (repository: string) => Promise<void>;
  repository: string;
  repositoryBlocked: boolean;
  repositoryError?: string | null;
  isBootstrapReady: boolean;
  plannerRunning: boolean;
  active: boolean;
  foregroundGeneration: RefObject<number>;
  acceptConversationSnapshot: (snapshot: Snapshot, runId: string, generation: number) => boolean;
  resumeAcceptedConversation: (receipt: Snapshot, generation: number) => Promise<Snapshot>;
}

/** Branch a durable turn and project the selected version into its owning conversation. */
export function useConversationEdits({
  state, routeType, selected, selectedMergerId, setSelectedMergerId, sessionEntries, effectiveMessages,
  setSessionEntries, setGoal, setError, cancelEdit, startPlanGoal, run, requireRepository, repository,
  repositoryBlocked, repositoryError, isBootstrapReady, plannerRunning, active, foregroundGeneration,
  acceptConversationSnapshot, resumeAcceptedConversation,
}: ConversationEditsOptions) {
  const [pendingReplacement, setPendingReplacement] = useState<PlannerReplacement | null>(null);
  const startReplacement = useCallback((replacement: PlannerReplacement) => {
    const { generation, runId, goal, options, edited } = replacement;
    if (generation !== foregroundGeneration.current) return;
    const launch = startPlanGoal(goal, options, "graph", runId, false, edited);
    if (launch.accepted) {
      setPendingReplacement(null);
    } else {
      // The edit is already durable. Retry a local preflight rejection without
      // branching again; stream failures still use Planner recovery.
      setPendingReplacement(replacement);
    }
  }, [foregroundGeneration, startPlanGoal]);
  const retryPlannerReplacement = pendingReplacement && !plannerRunning &&
    pendingReplacement.generation === foregroundGeneration.current && pendingReplacement.runId === state.runId &&
    pendingReplacement.planningId === state.planningId &&
    !state.events.some(event => event.sequence > pendingReplacement.editSequence && event.type === "planner_conversation_edited")
    ? () => startReplacement(pendingReplacement) : undefined;

  const handleEditMessageSubmit = useCallback(async (
    targetMsg: ChatMessage,
    newText: string,
    selectedVersion?: number,
    editedImages?: ImageAttachment[],
  ) => {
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
      return isCurrent();
    };
    const acceptReceipt = (snapshot: Snapshot) => acceptConversationSnapshot(snapshot, state.runId, generation);
    const finishAcceptedEdit = async (receipt: Snapshot, merger?: { id: string; node: string }) => {
      // The accepted branch is durable even if resuming it later fails.
      cancelEdit();
      const snapshot = await resumeAcceptedConversation(receipt, generation);
      if (!isCurrent()) return false;
      if (merger) {
        const next = snapshot.mergers?.filter(item => item.node === merger.node).at(-1);
        if (next && next.id !== merger.id) setSelectedMergerId(next.id);
      }
      return true;
    };
    const replacePlannerTurn = (receipt: Snapshot, goal: string, options: PlannerInput, edited: ChatMessage, prepare: () => void) => {
      // A transport recovery can return a projection instead of the original
      // response. A prior, even identical, edit cannot authorize this launch.
      const edit = [...receipt.events].reverse().find(event => event.type === "planner_conversation_edited");
      if (!edit || edit.sequence <= (state.events.at(-1)?.sequence ?? -1) || edit.instruction !== goal.trim()) {
        setError(t("执行记录与请求不匹配"));
        return false;
      }
      if (goal.trimStart().startsWith("/")) options = { ...options, literalSlash: edit.literal_slash !== false };
      // Apply a committed cut once. A preflight retry must never reinstall
      // the entries captured at edit time over newer local work.
      prepare();
      startReplacement({ runId: state.runId, generation, planningId: receipt.planningId, goal, options, edited,
        editSequence: edit.sequence });
      cancelEdit();
      return true;
    };
    const reportEditError = (error: unknown) => {
      if (isCurrent()) setError(String(error));
      return false;
    };
    const cleanText = newText.trim();
    const nextImages = editedImages !== undefined
      ? (editedImages.length > 0 ? editedImages : undefined)
      : targetMsg.images;
    if (!cleanText && !nextImages?.length) return false;
    if (repositoryBlocked) {
      setError(repositoryError || t("正在确认项目绑定，请稍后重试。"));
      return false;
    }
    const currentMergerNode = selectedMergerNode(state.graph, state.mergers, selected, selectedMergerId);
    const mergerExecutionById = targetMsg.executionId ? (state.mergers ?? []).find(m => m.id === targetMsg.executionId) : undefined;
    const isMergerMessage = Boolean(
      mergerExecutionById ||
      (!targetMsg.executionId && currentMergerNode && (targetMsg.node === currentMergerNode || !targetMsg.node))
    );

    if (!isMergerMessage && (state.phase === "publishing" || state.phase === "merging" || state.phase === "publication_failed")) {
      setError(t("发布期间不能修改消息，请等待发布结束或处理发布失败。"));
      return false;
    }

    const parsedExisting = parseMessageAttachmentsAndText(targetMsg.text, targetMsg.files, targetMsg.images);
    const cleanExisting = nodeInstructionText(parsedExisting.cleanText);

    const attachmentPrefix = extractLeadingAttachmentPrefix(targetMsg.text);
    const oldBackendText = prependAttachmentPrefix(attachmentPrefix, cleanExisting);
    const backendGoal = prependAttachmentPrefix(attachmentPrefix, cleanText);

    const isInitialGoal = targetMsg.id === "msg-initial-goal" || (!targetMsg.node && (
      (sessionEntries.length > 0 && sessionEntries[0].id === targetMsg.id) ||
      effectiveMessages[0]?.id === targetMsg.id
    ));
    if (plannerRunning && !targetMsg.node && routeType !== "serial") {
      setError(t("请先停止或等待正在运行的 Planner 完成，再修改历史消息。"));
      return false;
    }

    // Choosing an existing version activates that Pi tree branch. It must not
    // be represented as another user edit, otherwise 2/2 would become 3/3.
    if (selectedVersion !== undefined) {
      const selectedVersionData = targetMsg.versions?.[selectedVersion];
      if (!selectedVersionData || selectedVersion < 0 || selectedVersion >= (targetMsg.versions?.length ?? 0)) {
        setError(t("无法定位要切换的对话版本，请重新加载对话后重试。"));
        return false;
      }
      const selectedText = nodeInstructionText(selectedVersionData.text);
      if (!selectedText && !selectedVersionData.images?.length) return false;

      if (isMergerMessage) {
        const mergerTargetNode = targetMsg.node && (targetMsg.node === "merger" || targetMsg.node.startsWith("merge:"))
          ? targetMsg.node
          : (mergerExecutionById?.node ?? currentMergerNode ?? "merger");
        const targetMerger = mergerExecutionById
          ?? (state.mergers ?? []).filter(m => m.node === mergerTargetNode).at(-1)
          ?? (state.mergers ?? []).find(m => m.id === selectedMergerId);

        if (!targetMerger) {
          setError(t("无法定位这条消息对应的 Pi 会话。请重新加载对话后重试。"));
          return false;
        }
        const running = targetMerger.status === "running";
        if (!running && targetMerger.status !== "failed") {
          setError(t("merger 已结束，只能查看执行记录"));
          return false;
        }
        let selectedMessage: ChatMessage = withoutSteerIdentity({
          ...targetMsg,
          text: selectedText,
          images: selectedVersionData.images,
          currentVersionIndex: selectedVersion,
          delivery: undefined,
          executionId: undefined,
        });
        if (running) selectedMessage = newExecutionSteer(selectedMessage, targetMerger.id);
        try {
          if (!await requireEditRepository()) return false;
          const receipt = await runtimeService.control(running ? "steer" : "continue_merger", {
            runId: state.runId,
            node: targetMerger.node,
            executionId: targetMerger.id,
            instruction: selectedText,
            literalSlash: selectedText.startsWith("/") || undefined,
            images: selectedVersionData.images,
            requestId: selectedMessage.steerRequestId,
          });
          if (!acceptReceipt(receipt)) return false;
          // The continuation opening is already recorded by its new execution.
          // Only a live Steer has a new local request to reconcile.
          if (running) setSessionEntries(prev => [...(prev.length ? prev : effectiveMessages), selectedMessage]);
          return await finishAcceptedEdit(receipt, targetMerger);
        } catch (error) {
          return reportEditError(error);
        }
      }

      const selectedNode = state.graph.nodes.find((item) => item.id === selected);
      const selectedNodeName = targetMsg.node || (selectedNode ? selectedNode.id : (
        routeType === "serial" && state.graph.nodes.length > 0 ? (state.graph.nodes[0]?.id || "task") : undefined
      ));
      const selectedExecutionId = selectedVersionData.executionId ||
        (selectedNodeName ? executionIdForVersion(state, selectedNodeName, selectedText) : undefined);
      const selectedExecution = selectedExecutionId
        ? state.executions.find(item => item.id === selectedExecutionId)
        : undefined;
      const selectedMessage = withoutSteerIdentity({
        ...targetMsg,
        text: selectedText,
        images: selectedVersionData.images,
        currentVersionIndex: selectedVersion,
      });
      try {
        if (!await requireEditRepository()) return false;
        if (!selectedNodeName) {
          if (routeType !== "graph" || !state.runId) throw new Error(t("当前没有可回退的 Planner 会话。"));
          const snap = await runtimeService.editPlanner({ runId: state.runId,
            oldText: selectedText, instruction: selectedText, hasImages: !!selectedVersionData.images?.length, versionIndex: selectedVersion });
          if (!acceptReceipt(snap)) return false;
          return replacePlannerTurn(snap, selectedText, { images: selectedVersionData.images }, selectedMessage, () => {
            if (isInitialGoal) {
              setSessionEntries([selectedMessage]);
              setGoal(selectedText);
            } else {
              setSessionEntries(prev => {
                const index = prev.findIndex(entry => entry.id === targetMsg.id);
                return index >= 0 ? prev.slice(0, index) : effectiveMessages.slice(0, 1);
              });
            }
          });
        }
        if (!selectedExecution || selectedExecution.node !== selectedNodeName ||
            !["completed", "failed", "paused", "running"].includes(selectedExecution.status)) {
          throw new Error(t("无法定位这条消息对应的 Pi 会话。请重新加载对话后重试。"));
        }
        const previousEventSequence = state.events.at(-1)?.sequence ?? Number.NEGATIVE_INFINITY;
        const preEditIds = new Set(sessionEntries.map(entry => entry.id));
        const snap = await runtimeService.editNode({
          runId: state.runId, node: selectedNodeName, executionId: selectedExecution.id,
          oldText: selectedText, instruction: selectedText, images: selectedVersionData.images,
          versionIndex: selectedVersion,
        });
        if (!acceptReceipt(snap)) return false;
        if (isInitialGoal) setGoal(selectedText);
        setSessionEntries(prev => sessionEntriesAfterNodeEdit({
          entries: prev,
          snapshot: snap,
          targetNode: selectedNodeName,
          targetMsg,
          updatedMsg: selectedMessage,
          previousEventSequence,
          preEditIds,
        }));
        return await finishAcceptedEdit(snap);
      } catch (error) {
        return reportEditError(error);
      }
    }

    const editedOpening = (receipt: Snapshot): ChatMessage => {
      const type = routeType === "graph" ? "planner_conversation_edited" : "conversation_edited";
      const timestamp = openingEditTime(receipt.events, type) ?? Date.now();
      const versions = targetMsg.versions ?? [{ id: "v1", text: targetMsg.text, files: targetMsg.files,
        images: targetMsg.images, timestamp: targetMsg.timestamp ?? timestamp }];
      const replacement = { text: backendGoal, files: parsedExisting.attachments, images: nextImages, timestamp };
      return { ...targetMsg, ...replacement, runId: state.runId,
        versions: [...versions, { id: `v${timestamp}`, ...replacement }], currentVersionIndex: versions.length };
    };

    if (routeType === "graph" && state.runId && (state.planningId || targetMsg.plannerSource) && (isInitialGoal || !targetMsg.node)) {
      try {
        if (!await requireEditRepository()) return false;
        const input = {
          runId: state.runId, oldText: oldBackendText, instruction: backendGoal, hasImages: !!nextImages?.length,
          messageTimestamp: targetMsg.piMessageTimestamp, plannerSteerId: targetMsg.plannerSteerId,
        };
        const snap = await runtimeService.editPlanner(targetMsg.plannerSource ? { ...input, ...targetMsg.plannerSource } : input);
        if (!acceptReceipt(snap)) return false;
        // Only Pi can distinguish an opening from an identical inline user.
        // The selector belongs to this edit, never the replacement launch.
        const edit = snap.events.slice().reverse().find(event => event.type === "planner_conversation_edited");
        const options = { displayText: backendGoal, files: parsedExisting.attachments, images: nextImages };
        if (edit?.first_turn ?? isInitialGoal) {
          const updated = withoutSteerIdentity(editedOpening(snap));
          if (!isInitialGoal) updated.id = "msg-initial-goal";
          updated.parentId = null;
          return replacePlannerTurn(snap, backendGoal, options, updated, () => {
            setSessionEntries([updated]);
            setGoal(cleanText);
          });
        }
        const { updatedMsg, previousEntries } = branchEditedMessageEntries(
          sessionEntries, targetMsg, backendGoal, parsedExisting.attachments, withoutSteerIdentity, nextImages,
        );
        // Durable replay, not an optimistic copy, owns the replacement row.
        return replacePlannerTurn(snap, backendGoal, options, updatedMsg, () => setSessionEntries(previousEntries));
      } catch (error) { return reportEditError(error); }
    }

    if (isInitialGoal) {
      // Serial's initial prompt is a Pi user turn too: branch before it in the
      // existing Run instead of pretending a new unrelated Run is a tree edit.
      if (routeType === "serial" && state.approved && state.graph.nodes.length > 0) {
        const node = state.graph.nodes[0].id;
        const first = nodeConversationExecutions(state, node)[0];
        if (!first || !["completed", "failed", "paused"].includes(first.status)) {
          setError(t("请等待当前执行结束后再修改初始消息。"));
          return false;
        }
        return run(async () => {
          if (!await requireEditRepository()) return false;
          const snap = await runtimeService.editNode({
            runId: state.runId, node, executionId: first.id,
            oldText: state.originalGoal, instruction: backendGoal, images: nextImages,
          });
          if (!acceptReceipt(snap)) return false;
          setGoal(cleanText);
          setSessionEntries([{ ...editedOpening(snap), id: "msg-initial-goal", node: undefined }]);
          return finishAcceptedEdit(snap);
        });
      }
      if (state.runId && active) {
        try {
          await runtimeService.control("stop", { runId: state.runId });
        } catch (error) { return reportEditError(error); }
        if (!isCurrent()) return false;
      }

      const currentInitial = sessionEntries[0] || targetMsg;
      const initialVersion: ChatMessageVersion = {
        id: "v1",
        text: currentInitial.text,
        files: currentInitial.files,
        images: currentInitial.images,
        timestamp: currentInitial.timestamp || Date.now(),
      };
      const newVersion: ChatMessageVersion = {
        id: `v${Date.now()}`,
        text: backendGoal,
        files: parsedExisting.attachments,
        images: nextImages,
        timestamp: Date.now(),
      };
      const versions = [...(currentInitial.versions || [initialVersion]), newVersion];

      const updatedInitialMsg: ChatMessage = {
        id: "msg-initial-goal",
        parentId: null,
        role: "user",
        text: backendGoal,
        files: parsedExisting.attachments,
        images: nextImages,
        timestamp: Date.now(),
        versions,
        currentVersionIndex: versions.length - 1,
      };

      // Let the fresh Run install the edited opening turn only after preflight.
      // A rejected launch must leave the original row and its editor intact.
      const launch = startPlanGoal(
        backendGoal,
        { displayText: backendGoal, files: parsedExisting.attachments, images: nextImages, literalSlash: backendGoal.startsWith("/") || undefined },
        routeType === "graph" ? "graph" : "serial",
        undefined,
        true,
        updatedInitialMsg,
      );
      if (!launch.accepted) return false;
      cancelEdit();
      return true; // Execution/recovery now belongs to the new Run.
    }

    if (isMergerMessage) {
      const mergerTargetNode = targetMsg.node && (targetMsg.node === "merger" || targetMsg.node.startsWith("merge:"))
        ? targetMsg.node
        : (mergerExecutionById?.node ?? currentMergerNode ?? "merger");
      const targetMerger = mergerExecutionById
        ?? (state.mergers ?? []).filter(m => m.node === mergerTargetNode).at(-1)
        ?? (state.mergers ?? []).find(m => m.id === selectedMergerId);

      if (!targetMerger) {
        setError(t("无法定位这条消息对应的 Pi 会话。请重新加载对话后重试。"));
        return false;
      }
      const running = targetMerger.status === "running";
      if (!running && targetMerger.status !== "failed") {
        setError(t("merger 已结束，只能查看执行记录"));
        return false;
      }

      const baseEntries = sessionEntries.length > 0 ? sessionEntries : effectiveMessages;
      const requestId = running ? createUuid() : undefined;
      const { updatedMsg } = branchEditedMessageEntries(
        baseEntries, targetMsg, backendGoal, parsedExisting.attachments,
        msg => running ? newExecutionSteer(msg, targetMerger.id, requestId) : withoutSteerIdentity({
          ...msg, delivery: undefined, executionId: undefined,
        }),
        nextImages,
      );

      return run(async () => {
        try {
          if (!await requireEditRepository()) return false;
          const receipt = await runtimeService.control(running ? "steer" : "continue_merger", {
            runId: state.runId,
            node: targetMerger.node,
            executionId: targetMerger.id,
            instruction: backendGoal,
            literalSlash: backendGoal.startsWith("/") || undefined,
            images: nextImages,
            requestId,
          });
          if (!acceptReceipt(receipt)) return false;
          if (running) setSessionEntries(prev => [...(prev.length ? prev : effectiveMessages), updatedMsg]);
          return await finishAcceptedEdit(receipt, targetMerger);
        } catch (error) {
          return reportEditError(error);
        }
      });
    }

    const { updatedMsg, previousEntries } = branchEditedMessageEntries(
      sessionEntries,
      targetMsg,
      backendGoal,
      parsedExisting.attachments,
      msg => withoutSteerIdentity({
        ...msg,
        delivery: state.nodes[targetMsg.node || selected]?.status === "completed" ? undefined : msg.delivery,
      }),
      nextImages,
    );

    const selectedNode = state.graph.nodes.find((item) => item.id === selected);
    const targetNodeName = targetMsg.node || (selectedNode ? selectedNode.id : (
      routeType === "serial" && state.graph.nodes.length > 0 ? (state.graph.nodes[0]?.id || "task") : undefined
    ));

    if (!targetNodeName) {
      if (routeType !== "graph" || !state.runId) {
        setError(t("当前没有可回退的 Planner 会话。"));
        return false;
      }
      try {
        if (!await requireEditRepository()) return false;
        const snap = await runtimeService.editPlanner({ runId: state.runId,
          oldText: oldBackendText, instruction: backendGoal, hasImages: !!nextImages?.length });
        if (!acceptReceipt(snap)) return false;
        return replacePlannerTurn(snap, backendGoal, { displayText: backendGoal, files: parsedExisting.attachments, images: nextImages }, updatedMsg,
          () => setSessionEntries([...previousEntries, updatedMsg]));
      } catch (error) { return reportEditError(error); }
    }
    {
      const eventSequence = targetMsg.id.startsWith("event-")
        ? Number(targetMsg.id.slice("event-".length)) : NaN;
      const sourceEvent = Number.isInteger(eventSequence)
        ? state.events.find((event) => event.sequence === eventSequence)
        : undefined;
      let resolvedExecutionId = sourceEvent
        ? executionIdForMessage(state, sourceEvent) ?? targetMsg.executionId
        : targetMsg.executionId ?? executionIdForVersion(state, targetNodeName, cleanExisting);
      if (
        targetMsg.userTurnOffset === undefined &&
        resolvedExecutionId &&
        state.supersededExecutionIds?.includes(resolvedExecutionId)
      ) {
        const activeReplacementId = executionIdForVersion(state, targetNodeName, cleanExisting);
        if (activeReplacementId && !state.supersededExecutionIds.includes(activeReplacementId)) {
          resolvedExecutionId = activeReplacementId;
        }
      }
      const execution = state.executions.find((item) => item.id === resolvedExecutionId);
      if (!execution || execution.node !== targetNodeName ||
          !["completed", "failed", "paused", "running"].includes(execution.status) ||
          (state.supersededExecutionIds?.includes(execution.id) && targetMsg.userTurnOffset === undefined &&
            !nodeConversationExecutions(state, targetNodeName).some(item => item.id === execution.id && item.historyEndOffset !== undefined))) {
        setError(t("无法定位这条消息对应的 Pi 会话。请重新加载对话后重试。"));
        return false;
      }
      const previousEventSequence = state.events.at(-1)?.sequence ?? Number.NEGATIVE_INFINITY;
      const preEditIds = new Set(sessionEntries.map(entry => entry.id));
      const dropTargetNodeEntries = targetMsg.userTurnOffset !== undefined || targetMsg.id === `task-${targetNodeName}`;
      return run(async () => {
        if (!await requireEditRepository()) return false;
        const snap = await runtimeService.editNode({
          runId: state.runId, node: targetNodeName, executionId: execution.id,
          oldText: oldBackendText, instruction: backendGoal, images: nextImages,
          userTurnOffset: targetMsg.userTurnOffset,
        });
        if (!acceptReceipt(snap)) return false;
        // Cursor edits are projected from durable events and retained log
        // prefixes, never from a text-matched optimistic version of that row.
        setSessionEntries(prev => sessionEntriesAfterNodeEdit({
          entries: prev,
          snapshot: snap,
          targetNode: targetNodeName,
          targetMsg,
          updatedMsg,
          previousEventSequence,
          preEditIds,
          dropTargetNodeEntries,
        }));
        return finishAcceptedEdit(snap);
      });
    }
  }, [
    repositoryBlocked, repositoryError, state, sessionEntries, effectiveMessages, routeType, selected,
    selectedMergerId, plannerRunning, isBootstrapReady, active, repository, startPlanGoal, startReplacement, requireRepository,
    acceptConversationSnapshot, resumeAcceptedConversation, run, foregroundGeneration, cancelEdit, setGoal, setError, setSessionEntries, setSelectedMergerId,
  ]);

  const handleSwitchMessageVersion = useCallback((message: ChatMessage, index: number) => {
    const version = message.versions?.[index];
    if (!version || index === message.currentVersionIndex) return;
    const execution = version.executionId
      ? (state.executions.find(item => item.id === version.executionId)
         ?? (state.mergers ?? []).find(item => item.id === version.executionId))
      : undefined;
    void handleEditMessageSubmit({ ...message, images: version.images,
      executionId: execution?.id ?? message.executionId }, version.text, index);
  }, [handleEditMessageSubmit, state.executions, state.mergers]);

  return { handleEditMessageSubmit, handleSwitchMessageVersion, retryPlannerReplacement };
}
