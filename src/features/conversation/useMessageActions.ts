import { useConversationEdits } from "../../hooks/useConversationEdits";
import type { usePlannerLifecycle } from "../../hooks/usePlannerLifecycle";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t, localizeError } from "../../i18n";
import { selectedMergerNode } from "../../lib/graphNodeIdentity";
import { nodeInstructionText } from "../../lib/pendingSteers";
import { createUuid } from "../../lib/uuid";
import type { QueuedMessageSelection } from "../../services/composerDrafts";
import { plannerSteerOwner } from "../../services/plannerSteers";
import { ApiRequestError } from "../../services/apiClient";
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
    setEditPrefillText, setRevertedPlannerSteers, handleCancelEditMessage } = session;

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
      if (delivery === "steered" && executionId) {
        const clean = nodeInstructionText(textToRecord);
        const inlineAccepted = state.events.filter(event => event.type === "steered" && event.execution_id === executionId &&
          nodeInstructionText(event.instruction ?? "") === clean).length;
        message.inlineSteerOrdinal = Math.max(inlineAccepted, ...sessionEntries.filter(entry => entry.delivery === "steered" &&
          entry.executionId === executionId && nodeInstructionText(entry.text) === clean)
          .map(entry => (entry.inlineSteerOrdinal ?? -1) + 1));
        const accepted = state.events.filter(event => event.type === "steered" && event.execution_id === executionId && !event.images?.length &&
          nodeInstructionText(event.instruction ?? "") === clean).length;
        message.steerOrdinal = Math.max(accepted, ...sessionEntries.filter(entry => entry.delivery === "steered" && !entry.images?.length && !entry.files?.length &&
          entry.executionId === executionId && nodeInstructionText(entry.text) === clean)
          .map(entry => (entry.steerOrdinal ?? -1) + 1));
      }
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
        const accepted = [...receipt.events].reverse().find(event => event.request_id === message.steerRequestId) ?? receipt.events.at(-1);
        const queuedOnly = accepted?.type === "node_messaged" && accepted.queued;
        const snapshot = queuedOnly ? receipt : await resumeAcceptedConversation(receipt, generation);
        if (isCurrent()) onAccepted?.(snapshot);
        return true;
      } catch (error) {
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
      // A steer the send did not hand to the Planner belongs to the composer:
      // drop the card, keep the failure reason, and remember the request ID so
      // the durable submission cannot render the same instruction a second
      // time beside the draft it was returned to.
      const revertToComposer = (reason: string) => {
        const requestId = message.plannerSteerId;
        removeMessage(message);
        if (requestId) setRevertedPlannerSteers(prev => prev.has(requestId) ? prev : new Set([...prev, requestId]));
        setError(reason);
        return false;
      };
      // A thrown request proves nothing on its own. Only the durable log knows
      // whether the Planner holds this instruction; an unreadable log keeps the
      // card, because preserving an uncertain copy is safer than a second copy
      // that could be sent again.
      const recoverPlannerSteer = async (runId: string, requestId?: string) => {
        if (!requestId) return { recorded: false, status: undefined, error: undefined };
        try {
          const snapshot = await runtimeService.snapshotForRun(runId);
          const events = (snapshot.events ?? []).filter(event => event.request_id === requestId);
          const latest = [...events].reverse().find(event => event.type === "planner_steer_status");
          return {
            recorded: events.some(event => event.type === "planner_steer_submitted"),
            status: latest?.status,
            error: latest?.error,
          };
        } catch {
          return null; // An unreadable log is not proof of either acceptance or rejection.
        }
      };
      return run(async () => {
        try {
          const snapshot = await runtimeService.control(options?.interrupt ? "interrupt_steer_planner" : "steer_planner", {
            runId: planningRunId, instruction: text, streamingBehavior: options?.mode, literalSlash: options?.literalSlash,
            images: options?.images, requestId: message.plannerSteerId,
          });
          const events = snapshot.events ?? [];
          const submitted = events.some(event => event.type === "planner_steer_submitted" && event.request_id === message.plannerSteerId);
          const latest = [...events].reverse().find(event => event.type === "planner_steer_status" && event.request_id === message.plannerSteerId);
          const status: ChatMessage["plannerSteerStatus"] | undefined = !submitted ? "unknown"
            : latest?.status === "queued" || latest?.status === "accepted" || latest?.status === "consumed" || latest?.status === "handled" || latest?.status === "failed" || latest?.status === "unknown"
              ? latest.status : "submitted";
          const owner = plannerSteerOwner({ recorded: submitted, status });
          if (submitted && owner !== "composer") {
            noteRunMessage(planningRunId, snapshot.config?.repository || state.config?.repository || config.repository);
          }
          // Retire only the optimistic card when detached. The receipt still
          // decides whether the originating composer should clear its draft.
          if (!isCurrent()) { removeMessage(message); return owner === "pending"; }
          // A rejected or unrecorded submission never became a Planner turn, so
          // it is still the user's draft rather than a delivered message.
          if (owner === "composer") {
            return revertToComposer(latest?.error
              ? t("提交失败：{0}", localizeError(latest.error))
              : t("Planner 未接收这条消息，请检查后重试。"));
          }
          setSessionEntries(prev => prev.map(entry => entry.id === message.id
            ? { ...entry, plannerSteerStatus: status, plannerSteerError: latest?.error } : entry));
          return true;
        } catch (error) {
          const failure = error instanceof Error ? error.message : String(error);
          if (error instanceof ApiRequestError && error.code === "PLANNER_INACTIVE") {
            removeMessage(message);
            if (!isCurrent()) return false;
            return startPlanGoal(text, options, "graph", planningRunId, false, undefined, true).accepted;
          }
          // The response proves neither delivery nor rejection, so let the
          // durable log decide who owns the instruction: a request the log
          // records stays a card (and is never resent), one it never recorded
          // is still the user's draft.
          const durable = await recoverPlannerSteer(planningRunId, message.plannerSteerId);
          const recorded = durable !== null && plannerSteerOwner(durable) === "pending";
          if (!isCurrent()) { removeMessage(message); return recorded; }
          if (!durable || recorded) {
            setSessionEntries(prev => prev.map(entry => entry.id === message.id
              ? { ...entry, plannerSteerStatus: "unknown", plannerSteerError: durable?.error ?? failure } : entry));
            setError(t("送达状态未知，请检查对话后再重试：{0}", localizeError(durable?.error ?? failure)));
            return true;
          }
          return revertToComposer(t("提交失败：{0}", localizeError(durable.error ?? failure)));
        }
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

  const withdrawMessages = async (node: string | undefined, requestId: string, queued?: QueuedMessageSelection) => {
    const { runId } = state;
    const generation = foregroundGeneration.current;
    const result = await runtimeService.withdrawMessages(runId, node, requestId, queued);
    if (result.snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
    operations.applyForegroundSnapshot(result.snapshot, generation, true);
    return result.messages;
  };

  return {
    withdrawMessages: useStableCallback(withdrawMessages),
    send: useStableCallback(handleSendMessage), edit: useStableCallback(handleEditMessageSubmit),
    switchVersion: useStableCallback(handleSwitchMessageVersion), retryPlannerReplacement,
  };
}
