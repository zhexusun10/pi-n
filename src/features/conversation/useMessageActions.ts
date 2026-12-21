import { useConversationEdits } from "../../hooks/useConversationEdits";
import type { usePlannerLifecycle } from "../../hooks/usePlannerLifecycle";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t, localizeError } from "../../i18n";
import { selectedMergerNode } from "../../lib/graphNodeIdentity";
import { plannerSteerOwner, plannerSteerReceipt, recordedMessageLookup } from "../../lib/steerDelivery";
import { createUuid } from "../../lib/uuid";
import type { QueueOwner, QueuedMessageSelection } from "../../services/composerDrafts";
import { ApiRequestError, CompletedWithoutResultError } from "../../services/apiClient";
import { runtimeService } from "../../services/runtime";
import { dispatchTiming } from "../../services/turnTiming";
import type { ChatMessage, FileAttachment, ImageAttachment, Snapshot } from "../../types";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { ConversationSession } from "./useConversationSession";
import type { RunOperations } from "./useRunOperations";

export function useMessageActions(state: Snapshot, operations: RunOperations, planner: PlannerSession,
  session: ConversationSession, startPlanGoal: ReturnType<typeof usePlannerLifecycle>["startPlanGoal"], isBootstrapReady: boolean) {
  const { config, run, snapshots, setError, foregroundGeneration, repositoryBlocked, repositoryStatus,
    requireRepository, acceptConversationSnapshot, resumeAcceptedConversation, index } = operations;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { noteRunMessage } = index;
  const { goal, setGoal, routeType, selected, selectedMergerId, setSelectedMergerId, publishing, publicationFailed,
    isPlanning, backendPlanning, recoveredPlanning, active, plannerRunId, stream, setPlannerStream } = planner;
  const { sessionEntries, setSessionEntries, effectiveMessages, messagesByRunRef, setEditingMessage,
    setEditPrefillText, revertPlannerSteer, handleCancelEditMessage } = session;

  const handleSendMessage = (
    val: string,
    options?: { sentAt?: number; literalSlash?: boolean; mode?: "followUp" | "steer"; interrupt?: boolean; requestId?: string; displayText?: string; rawText?: string; files?: Array<File | FileAttachment>; images?: ImageAttachment[] }
  ): boolean | Promise<boolean> => {
    const sentAt = options?.sentAt ?? performance.now();
    const text = val.trim();
    if (!text && !options?.images?.length) return false;
    if (repositoryBlocked) {
      setError(repositoryStatus?.error || t("正在确认项目绑定，请稍后重试。"));
      return false;
    }
    const selectedNode = state.graph.nodes.find(item => item.id === selected);
    const mergerNodeName = selectedMergerNode(state.graph, state.mergers, selected, selectedMergerId);
    const targetNodeName = mergerNodeName || selectedNode?.id ||
      (routeType === "serial" ? state.graph.nodes[0]?.id : undefined);
    const selectedMerger = mergerNodeName
      ? ((state.mergers ?? []).find(item => item.id === selectedMergerId && item.node === mergerNodeName)
          ?? (state.mergers ?? []).filter(item => item.node === mergerNodeName).at(-1))
      : undefined;
    // The backend checks the selected node's physical workspace against the
    // pinned publication inputs. A disjoint private node can keep working;
    // publication is not a conversation-wide message lock.
    if ((publishing || publicationFailed) && !selectedNode && selectedMerger?.node !== "merger" && selectedMerger?.status !== "running") {
      setError(t("发布期间不能介入节点，请等待发布结束或处理发布失败。"));
      return false;
    }
    const generation = foregroundGeneration.current;
    const isCurrent = () => generation === foregroundGeneration.current;
    const displayMsg = options?.displayText !== undefined ? options.displayText : text;
    const fileAttachments: FileAttachment[] | undefined = options?.files && options.files.length > 0
      ? options.files.map(f => ({ name: f.name, size: f.size, type: f.type }))
      : undefined;
    const recordMessage = (textToRecord: string, delivery?: ChatMessage["delivery"], executionId?: string, plannerSteer = false) => {
      const id = options?.requestId ?? createUuid();
      const message: ChatMessage = {
        id: `msg-${id}`, parentId: (sessionEntries.at(-1) || effectiveMessages.at(-1))?.id ?? null,
        role: "user", text: textToRecord, images: options?.images, files: fileAttachments, timestamp: Date.now(),
        runId: state.runId || plannerRunId,
        // A Planner steer belongs to the Planner conversation even when a graph
        // node happens to be selected; a node tag would hide it from the
        // pending area and from the Planner history it is sent to.
        node: plannerSteer ? undefined : targetNodeName,
        conversationKind: plannerSteer ? undefined : selectedMerger ? "merger" : "task",
        delivery, executionId, animateAppear: true,
        ...(!plannerSteer ? { steerRequestId: id } : {}),
        ...(plannerSteer ? { plannerSteerId: id, plannerSteerStatus: "submitting" as const } : {}),
      };
      setSessionEntries(prev => [...(prev.length ? prev : effectiveMessages), message]);
      setEditingMessage(null);
      setEditPrefillText("");
      return message;
    };
    const removeMessage = (message: ChatMessage) => {
      if (message.runId) {
        const cached = messagesByRunRef.current.get(message.runId);
        if (cached) messagesByRunRef.current.set(message.runId, cached.filter(entry => entry.id !== message.id));
      }
      // The originating Run may have been reopened since dispatch. Retire its
      // optimistic row, but never flush a different Run's pending stream frame.
      if (message.runId !== snapshots.getView().runId) return;
      setSessionEntries(prev => prev.filter(entry => entry.id !== message.id));
      const live = stream.getSnapshot();
      if (live.runId === message.runId && live.items.some(item => item.id === message.id)) {
        setPlannerStream(prev => ({ ...prev, items: prev.items.filter(item => item.id !== message.id) }));
      }
    };
    // A lost response can race admission. Read back once, never resubmit;
    // absence from this snapshot is not proof that the writer rejected it.
    const readBack = async (runId: string) => {
      try {
        const snapshot = await runtimeService.snapshotForRun(runId);
        if (snapshot.runId !== runId) return;
        operations.applyForegroundSnapshot(snapshot, generation, true);
        return snapshot;
      } catch { return; }
    };
    const uncertain = (error: unknown) => error instanceof CompletedWithoutResultError ||
      (error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown === true);
    const reportUnknown = (error: unknown) => {
      if (isCurrent()) setError(t("送达状态未知，请检查对话后再重试：{0}", localizeError(error instanceof Error ? error.message : String(error))));
    };
    const submitNodeMessage = (action: "steer" | "intervene" | "continue_merger", message: ChatMessage, executionId?: string, nodeOverride?: string, onAccepted?: (snapshot: Snapshot) => void) => run(async () => {
      const resolvedNode = nodeOverride ?? targetNodeName;
      const nodeStatus = resolvedNode ? state.nodes[resolvedNode]?.status : undefined;
      const startsWork = !!state.runId && (
        action === "continue_merger"
        || (action === "intervene" && !state.paused && (nodeStatus === "completed" || nodeStatus === "failed"))
      );
      const workToken = startsWork ? Symbol(action) : null;
      if (workToken) beginLocalWork(workToken, state.runId);
      try {
        await requireRepository(state.config?.repository || config.repository);
        if (!isCurrent()) { removeMessage(message); return false; }
        if (!resolvedNode || (action !== "intervene" && !executionId)) {
          removeMessage(message);
          return false;
        }
        const fields = { runId: state.runId, node: resolvedNode, instruction: text,
          streamingBehavior: options?.mode, literalSlash: options?.literalSlash, images: options?.images, requestId: message.steerRequestId };
        const bindTiming = startsWork && action === 'intervene'
          ? dispatchTiming(routeType === 'serial' ? 'direct' : 'node', sentAt) : undefined;
        const receipt = action !== "intervene" && executionId
          ? await runtimeService.control(options?.interrupt && action === "steer" ? "interrupt_steer" : action,
              { ...fields, executionId })
          : await runtimeService.control("intervene", fields);
        if (bindTiming) {
          const next = [...receipt.executions].reverse().find(item => item.node === resolvedNode);
          if (next && !state.executions.some(item => item.id === next.id)) bindTiming(receipt.runId, next.id);
          else if (routeType === 'serial') bindTiming(receipt.runId);
        }
        noteRunMessage(receipt.runId, receipt.config?.repository || state.config?.repository || config.repository);
        if (!acceptConversationSnapshot(receipt, state.runId, generation)) {
          // The old composer may clear its accepted draft, but only the new
          // foreground owns view callbacks and automatic resume.
          removeMessage(message);
          return true;
        }
        // Passive input must not wake a paused Run. For other instructions,
        // resume is best-effort: failure cannot undo the accepted message.
        // The Merger continuation commits an anonymous opening, not a live
        // request. Retire this exact optimistic copy on its own response.
        if (action === "continue_merger") removeMessage(message);
        const accepted = recordedMessageLookup(receipt.events)(message);
        const resume = action === "continue_merger" || (accepted && !(accepted.type === "node_messaged" && accepted.queued));
        const snapshot = resume ? await resumeAcceptedConversation(receipt, generation) : receipt;
        if (isCurrent()) onAccepted?.(snapshot);
        return true;
      } catch (error) {
        if (uncertain(error)) {
          const snapshot = await readBack(state.runId);
          if (!snapshot || !recordedMessageLookup(snapshot.events)(message)) reportUnknown(error);
          return true;
        }
        removeMessage(message);
        throw error;
      } finally {
        if (workToken) endLocalWork(workToken);
      }
    }, { acceptWhenDetached: true });

    if (selectedMerger) {
      const running = selectedMerger.status === "running";
      // Completed mergers are read-only history; only running or failed mergers accept input.
      if (!running && selectedMerger.status !== "failed") {
        setError(t("merger 已结束，只能查看执行记录"));
        return false;
      }
      // Retain the attachment envelope to match the durable event exactly.
      // EditableUserBubble parses it into text and attachment cards.
      // A continuation starts a new merger execution; attaching the settled id
      // here would temporarily re-parent the previous output under this turn.
      const message = recordMessage(`[@${targetNodeName}] ${text}`, running ? "steered" : undefined, running ? selectedMerger.id : undefined);
      // Follow the continuation execution the runtime just created, so the pane
      // and composer address the live Pi session instead of the settled one.
      return submitNodeMessage(running ? "steer" : "continue_merger", message, selectedMerger.id, selectedMerger.node,
        running ? undefined : (snapshot) => {
          const next = (snapshot.mergers ?? []).filter(item => item.node === selectedMerger.node).at(-1);
          if (next && next.id !== selectedMerger.id) setSelectedMergerId(next.id);
        });
    }
    if (targetNodeName && state.nodes[targetNodeName]?.status === "completed") {
      return submitNodeMessage("intervene", recordMessage(selectedNode ? `[@${targetNodeName}] ${text}` : text));
    }
    const execution = targetNodeName && [...state.executions].reverse()
      .find(item => item.node === targetNodeName && item.status === "running");
    if (execution) {
      const message = recordMessage(`${targetNodeName !== "task" ? `[@${targetNodeName}] ` : ""}${text}`, "steered", execution.id);
      return submitNodeMessage("steer", message, execution.id);
    }
    // A selected waiting node owns its message even while the Planner runs.
    // Never send that node's queued input to the Planner instead.
    if (targetNodeName) {
      return submitNodeMessage("intervene", recordMessage(selectedNode ? `[@${targetNodeName}] ${text}` : text));
    }
    const planning = isPlanning || backendPlanning || recoveredPlanning?.status === "running";
    // A lost or cancelled stream may leave a promoted Direct draft without
    // its task until the next poll. Neither steer a Planner nor start a new Run.
    if (routeType === "serial" && (planning || (state.runId && state.phase === "draft"))) {
      setError(t("Direct 会话正在启动，请稍候再追加消息。"));
      return false;
    }
    if (planning) {
      // The viewed Run owns the Planner. A detached stream from an older
      // conversation must never receive this message.
      const planningRunId = state.runId || plannerRunId;
      if (!planningRunId || planningRunId.startsWith("pending-")) {
        setError(t("Planner 正在启动，请稍候再追加消息。"));
        return false;
      }
      // Pending steer is presentation state, not a Pi user turn. Inserting it
      // into the stream here would reorder output and close ongoing thinking.
      const message = recordMessage(displayMsg, undefined, undefined, true);
      return run(async () => {
        let snapshot: Snapshot | undefined;
        let failure: unknown;
        try {
          snapshot = await runtimeService.control(options?.interrupt ? "interrupt_steer_planner" : "steer_planner", {
            runId: planningRunId, instruction: text, streamingBehavior: options?.mode, literalSlash: options?.literalSlash,
            images: options?.images, requestId: message.plannerSteerId,
          });
          if (snapshot.runId !== planningRunId) throw new Error(t("执行记录与请求不匹配"));
          operations.applyForegroundSnapshot(snapshot, generation, true);
        } catch (error) {
          // An expired attempt isn't permission to launch another one.
          if (error instanceof ApiRequestError && !uncertain(error)) {
            removeMessage(message);
            throw error;
          }
          failure = error;
          snapshot = await readBack(planningRunId);
        }
        const id = message.plannerSteerId;
        const receipt = plannerSteerReceipt((snapshots.latest(planningRunId) ?? snapshot)?.events ?? [], id);
        if (!receipt.recorded) {
          const markUnknown = (entries: ChatMessage[]) => entries.map(entry => entry.id === message.id
            ? { ...entry, plannerSteerStatus: "unknown" as const } : entry);
          const cached = messagesByRunRef.current.get(planningRunId);
          if (cached) messagesByRunRef.current.set(planningRunId, markUnknown(cached));
          if (snapshots.getView().runId === planningRunId) setSessionEntries(markUnknown);
          reportUnknown(failure ?? t("执行记录与请求不匹配"));
          return true;
        }
        if (plannerSteerOwner(receipt) === "composer") {
          removeMessage(message);
          if (id) revertPlannerSteer(planningRunId, id);
          if (isCurrent()) setError(receipt.error ? t("提交失败：{0}", localizeError(receipt.error))
            : t("Planner 未接收这条消息，请检查后重试。"));
          return false;
        }
        noteRunMessage(planningRunId, snapshot?.config?.repository || state.config?.repository || config.repository);
        // The committed event is the only status. Local rows just bridge the
        // visible handoff to Pi's stream, never override a later receipt.
        if (!isCurrent()) removeMessage(message);
        return true;
      }, { acceptWhenDetached: true });
    }
    // A persisted compile/Planner Run is still the same conversation even when
    // its graph is empty, undecided, or its previous planning turn failed (for
    // example a conversational answer that created no nodes).
    const isGraphConversation = state.planType !== "serial" && state.planning?.planType !== "serial" && (
      routeType === "graph" || state.planType === "graph" || state.graph.nodes.length > 0 || !!state.planningId || !!state.planning?.planningId
    );
    if (isGraphConversation && state.runId && !state.runId.startsWith("pending-")) {
      return startPlanGoal(text, options, "graph", state.runId).accepted;
    }
    const baseGoal = state.originalGoal || goal;
    const fallbackMode = routeType === "graph" || state.planType === "graph" ? "graph" : undefined;
    return startPlanGoal(baseGoal && text ? t("{0}\n\n补充规划要求：\n{1}", baseGoal, text) : text, options, fallbackMode).accepted;
  };

  const { handleEditMessageSubmit, handleSwitchMessageVersion, retryPlannerReplacement } = useConversationEdits({
    state, routeType, selected, selectedMergerId, setSelectedMergerId, sessionEntries, effectiveMessages,
    setSessionEntries, setGoal, setError, cancelEdit: handleCancelEditMessage, startPlanGoal, run,
    requireRepository, repository: config.repository, repositoryBlocked, repositoryError: repositoryStatus?.error,
    isBootstrapReady, plannerRunning: isPlanning || backendPlanning || recoveredPlanning?.status === "running",
    active: active || isPlanning || backendPlanning, foregroundGeneration, acceptConversationSnapshot, resumeAcceptedConversation,
  });

  const withdrawMessages = async (owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) => {
    if (owner.runId !== state.runId) throw new Error(t("执行记录与请求不匹配"));
    const generation = foregroundGeneration.current;
    const result = await runtimeService.withdrawMessages(owner, requestId, queued);
    operations.applyForegroundSnapshot(result.snapshot, generation, true);
    return result.messages;
  };

  return {
    withdrawMessages: useStableCallback(withdrawMessages),
    send: useStableCallback(handleSendMessage), edit: useStableCallback(handleEditMessageSubmit),
    switchVersion: useStableCallback(handleSwitchMessageVersion), retryPlannerReplacement,
  };
}
