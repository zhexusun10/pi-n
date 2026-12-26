import { useConversationEdits } from "../../hooks/useConversationEdits";
import type { usePlannerLifecycle } from "../../hooks/usePlannerLifecycle";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t, localizeError } from "../../i18n";
import { canDispatchFrom, permissionSource, type PermissionSource } from "../../lib/runCapabilities";
import { selectedMergerNode } from "../../lib/graphNodeIdentity";
import { plannerSteerOwner, requestKey } from "../../lib/steerDelivery";
import { submissionId, type ComposerSubmission } from "./application/submission";
import { deliverExecutionInput, executionSubmission, needsReadBack } from "./application/executionDelivery";
import { conversationCursor, executionDestination, type ComposerDestination } from "./domain/composerTarget";
import type { QueueOwner, QueuedMessageSelection } from "../../services/composerDrafts";
import { indexConversationBranch } from "../../services/conversationBranch";
import { plannerSteerReceipt } from "../../services/executionIndex";
import { ApiRequestError, RunNotFoundError } from "../../services/apiErrors";
import { dispatchTiming } from "../../services/turnTiming";
import type { ChatMessage, Snapshot } from "../../types";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { ConversationSession } from "./useConversationSession";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "./application/runPublication";
import type { ConversationPort } from "../../services/conversationCommands";
import type { RepositoryAccess } from "../../hooks/useRepositoryStatus";
import type { RunReceipts } from "./useRunReceipts";

interface MessageInputs extends RunContext {
  foreground: Pick<RunForeground, "run" | "foregroundGeneration" | "runNavigation" | "setError">;
  repository: Pick<RepositoryAccess, "repositoryBlocked" | "repositoryStatus" | "requireRepository">;
  conversation: Omit<ConversationPort, "recoverStopped">;
  receipts: Pick<RunReceipts, "resumeAcceptedConversation" | "publishRunReceipt">;
}

export function useMessageActions(state: Snapshot, inputs: MessageInputs, planner: PlannerSession,
  session: ConversationSession, startPlanGoal: ReturnType<typeof usePlannerLifecycle>["startPlanGoal"], isBootstrapReady: boolean) {
  const { config, snapshots, conversation, index } = inputs;
  const { run, setError, foregroundGeneration, runNavigation } = inputs.foreground;
  const { repositoryBlocked, repositoryStatus, requireRepository } = inputs.repository;
  const { resumeAcceptedConversation, publishRunReceipt } = inputs.receipts;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { noteRunMessage } = index;
  const { goal, setGoal, routeType, selected, selectedMergerId, setSelectedMergerId, publishing, publicationFailed,
    isPlanning, backendPlanning, plannerRunning, active } = planner;
  const { sessionEntries, setSessionEntries, effectiveMessages, messagesByRunRef,
    revertPlannerSteer, handleCancelEditMessage } = session;

  // Recheck the conversation before dispatch, never reselect the attempt.
  // A live send can only reach its captured writer; a passive send must not
  // turn into a steer if a writer appeared while we were preparing it.
  const ownsView = useStableCallback((destination: ComposerDestination, source: PermissionSource) => {
    const view = snapshots.getView();
    if (!canDispatchFrom(source, view) || runNavigation.pendingId !== null ||
        destination.target.runId !== state.runId || view.runId !== state.runId) return false;
    if (destination.kind === "starting") return routeType === "serial";
    if (destination.kind === "planner" || destination.kind === "revision") {
      return routeType !== "serial" && !selected && (destination.kind === "planner" || !plannerRunning);
    }
    const { node } = destination.target;
    const merger = selectedMergerNode(state.graph, state.mergers, selected, selectedMergerId);
    if (destination.kind === "continue" || (destination.kind === "steer" && destination.role === "merger")) {
      return routeType === "graph" && merger === node;
    }
    if (merger || node !== (routeType === "serial" ? view.graph.nodes[0]?.id : selected)) return false;
    return destination.kind === "steer" || view.nodes[node]?.status !== "running";
  });

  const handleSendMessage = (val: string, options?: ComposerSubmission): boolean | Promise<boolean> => {
    const sentAt = options?.sentAt ?? performance.now();
    const text = val.trim();
    if (repositoryBlocked) {
      setError(repositoryStatus?.error || t("正在确认项目绑定，请稍后重试。"));
      return false;
    }
    // Programmatic Direct input (e.g. Hook authoring) starts here rather
    // than in PromptBox. Prepared submissions never take this path.
    if (!options && routeType === "serial") {
      const node = state.graph.nodes[0]?.id;
      const branch = indexConversationBranch(state);
      const direct = executionDestination(state, branch.index.stopped, "task", node, branch.byNode.get(node)?.executions.at(-1));
      if (direct) options = submissionId(conversationCursor(state, direct));
    }
    const cursor = options?.cursor;
    const destination = cursor?.destination;
    if (!destination || !options || cursor.runId !== destination.target.runId ||
        !ownsView(destination, cursor.source)) return false;
    const { kind, target } = destination;
    const { runId } = target;
    if (kind === "starting") {
      setError(t("Direct 会话正在启动，请稍候再追加消息。"));
      return false;
    }
    if (!text && !options.images?.length) return false;
    // Publication pins physical inputs, not the whole conversation. The
    // backend can still admit a disjoint private task or a running Merger.
    if ((publishing || publicationFailed) && (kind === "planner" || kind === "revision" ||
        (kind === "continue" && target.node !== "merger"))) {
      setError(t("发布期间不能介入节点，请等待发布结束或处理发布失败。"));
      return false;
    }
    if (kind === "revision") {
      // A persisted compile/Planner Run is still the same conversation even when
      // its graph is empty, undecided, or its previous planning turn failed (for
      // example a conversational answer that created no nodes).
      const isGraphConversation = state.planType !== "serial" && state.planning?.planType !== "serial" && (
        routeType === "graph" || state.planType === "graph" || state.graph.nodes.length > 0 || !!state.planningId || !!state.planning?.planningId
      );
      if (isGraphConversation && runId) return startPlanGoal({ goal: text, options, target: { kind: "revision", runId } }).accepted;
      const baseGoal = state.originalGoal || goal;
      const fallbackMode = routeType === "graph" || state.planType === "graph" ? "graph" : planner.planMode;
      return startPlanGoal({ goal: baseGoal && text ? t("{0}\n\n补充规划要求：\n{1}", baseGoal, text) : text, options,
        target: { kind: "new", mode: fallbackMode } }).accepted;
    }
    const generation = foregroundGeneration.current;
    const isCurrent = () => generation === foregroundGeneration.current;
    const { requestId: id, images, files, literalSlash, mode, interrupt } = options;
    const fields = { requestId: id, instruction: text, images, literalSlash, streamingBehavior: mode };
    const original: ChatMessage = {
      id: `msg-${id}`, parentId: (sessionEntries.at(-1) || effectiveMessages.at(-1))?.id ?? null,
      role: "user", runId, text, images, timestamp: Date.now(), animateAppear: true,
      files: files?.length ? files.map(({ name, size, type }) => ({ name, size, type })) : undefined,
    };
    const message: ChatMessage = kind === "planner"
      ? { ...original, text: options.displayText ?? text, plannerSteerId: id,
        plannerAttemptId: target.planningId, plannerSteerStatus: "submitting" }
      : executionSubmission(original, destination, id);
    setSessionEntries(prev => [...(prev.length ? prev : effectiveMessages), message]);
    handleCancelEditMessage();
    // The bridge lives in the originating Run, never in the Pi transcript.
    // A detached request may finish after that Run has already been reopened.
    const updateBridge = (outcome: "unknown" | "remove") => {
      const update = (entries: ChatMessage[]) => entries.flatMap(entry => {
        if (entry.id !== message.id || entry.runId !== runId || entry.plannerAttemptId !== message.plannerAttemptId) return [entry];
        return outcome === "unknown" ? [{ ...entry, plannerSteerStatus: "unknown" as const }] : [];
      });
      const cached = messagesByRunRef.current.get(runId);
      if (cached) messagesByRunRef.current.set(runId, update(cached));
      if (runId === snapshots.getView().runId) setSessionEntries(update);
    };
    // A lost response can race admission. Read back once, never resubmit;
    // absence from this snapshot is not proof that the writer rejected it.
    const readBack = async () => {
      try {
        const snapshot = await conversation.snapshotForRun(runId);
        if (snapshot.runId !== runId) return;
        publishRunReceipt(snapshot, { runId, generation }, { mode: "composer" });
        return snapshot;
      } catch { return; }
    };
    const reportUnknown = (error: unknown) => {
      if (isCurrent()) setError(t("送达状态未知，请检查对话后再重试：{0}", localizeError(error instanceof Error ? error.message : String(error))));
    };
    if (kind !== "planner") return run(async () => {
      const { node } = target;
      const nodeStatus = state.nodes[node]?.status;
      const startsWork = kind === "continue" || (kind === "intervene" && !state.paused &&
        (nodeStatus === "completed" || nodeStatus === "failed"));
      const workToken = startsWork ? Symbol(kind) : null;
      if (workToken) beginLocalWork(workToken, runId);
      try {
        await requireRepository(state.config?.repository || config.repository);
        if (!isCurrent() || !ownsView(destination, cursor.source)) { updateBridge("remove"); return false; }
        const bindTiming = startsWork && kind === "intervene"
          ? dispatchTiming(routeType === "serial" ? "direct" : "node", sentAt) : undefined;
        const delivery = await deliverExecutionInput(conversation, destination, message, options,
          async () => await readBack() ?? snapshots.latest(runId));
        if (delivery.outcome === "rejected") {
          updateBridge("remove");
          if (isCurrent()) setError(delivery.message);
          return false;
        }
        if (delivery.outcome === "unknown") {
          reportUnknown(delivery.error);
          return true;
        }
        const { receipt, sent: accepted, recovered } = delivery;
        if (recovered && kind !== "continue") return true;
        if (bindTiming) {
          const next = [...receipt.executions].reverse().find(item => item.node === node);
          if (next && !state.executions.some(item => item.id === next.id)) bindTiming(receipt.runId, next.id);
          else if (routeType === 'serial') bindTiming(receipt.runId);
        }
        noteRunMessage(receipt.runId, receipt.config?.repository || state.config?.repository || config.repository);
        if (!publishRunReceipt(receipt, { runId, generation }).current()) {
          // The old composer may clear its accepted draft, but only the new
          // foreground owns view callbacks and automatic resume.
          updateBridge("remove");
          return true;
        }
        // Passive input must not wake a paused Run. For other instructions,
        // resume is best-effort: failure cannot undo the accepted message.
        if (kind === "continue") {
          updateBridge("remove");
          // An exact retry can return a newer Run projection. Never resume
          // or select a replacement writer on the strength of this opening.
          const current = snapshots.latest(runId) ?? receipt;
          const latest = current.mergers?.filter(item => item.node === node).at(-1);
          if (accepted && accepted.execution_id !== latest?.id) return true;
        }
        const resume = kind === "continue" || (accepted && !(accepted.type === "node_messaged" && accepted.queued));
        const snapshot = resume ? await resumeAcceptedConversation(receipt, generation, cursor) : receipt;
        if (kind === "continue" && isCurrent() && ownsView(destination, cursor.source)) {
          const next = snapshot.mergers?.filter(item => item.node === node).at(-1);
          if (next && next.id !== target.executionId && (!accepted || next.id === accepted.execution_id)) {
            setSelectedMergerId(next.id);
          }
        }
        return true;
      } catch (error) {
        updateBridge("remove");
        throw error;
      } finally {
        if (workToken) endLocalWork(workToken);
      }
    }, { acceptWhenDetached: true });

    // Pending Planner input is presentation state, not a Pi user turn.
    // Inserting it into the stream would close ongoing thinking.
    const { planningId } = target;
    const reject = () => {
      updateBridge("remove");
      revertPlannerSteer(runId, requestKey(planningId, id));
    };
    return run(async () => {
      let snapshot: Snapshot | undefined;
      let failure: unknown;
      try {
        snapshot = await conversation.control(interrupt ? "interrupt_steer_planner" : "steer_planner",
          { ...target, ...fields });
        if (snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
        publishRunReceipt(snapshot, { runId, generation }, { mode: "composer" });
      } catch (error) {
        // Routing can reject a deleted Run before admission. In contrast,
        // failure to project a committed send cannot give the draft back.
        if (error instanceof RunNotFoundError || (error instanceof ApiRequestError && !needsReadBack(error))) {
          reject();
          throw error;
        }
        failure = error;
        snapshot = await readBack();
      }
      const latest = plannerSteerReceipt(snapshots.latest(runId), target, id);
      const receipt = latest.recorded ? latest : plannerSteerReceipt(snapshot, target, id);
      if (!receipt.recorded) {
        updateBridge("unknown");
        reportUnknown(failure ?? t("执行记录与请求不匹配"));
        return true;
      }
      if (plannerSteerOwner(receipt) === "composer") {
        reject();
        if (isCurrent()) setError(receipt.error ? t("提交失败：{0}", localizeError(receipt.error))
          : t("Planner 未接收这条消息，请检查后重试。"));
        return false;
      }
      noteRunMessage(runId, snapshot?.config?.repository || state.config?.repository || config.repository);
      // A detached receipt updates the durable cache, not a reopened view.
      // Keep its unknown card until that view sees the scoped event; never
      // offer the draft or a queue action on the strength of a lost reply.
      if (!isCurrent()) updateBridge(receipt.status === "unknown" ? "unknown" : "remove");
      return true;
    }, { acceptWhenDetached: true });
  };

  const { handleEditMessageSubmit, handleSwitchMessageVersion, retryPlannerReplacement } = useConversationEdits({
    conversation, state, routeType, setSelectedMergerId, sessionEntries, effectiveMessages,
    ownsEdit: session => {
      const view = snapshots.getView();
      if (runNavigation.pendingId !== null || view.runId !== session.runId || permissionSource(view) === "revoked") return false;
      if (session.routeType !== "graph") return true;
      const merger = selectedMergerNode(state.graph, state.mergers, selected, selectedMergerId);
      if (session.target.kind === "merger") return merger === session.target.node;
      if (session.target.kind === "node") return !merger && selected === session.target.selector.node;
      return session.target.kind === "unavailable" || !selected;
    },
    setSessionEntries, setGoal, setError, cancelEdit: handleCancelEditMessage, startPlanGoal, run,
    requireRepository, repository: config.repository, repositoryBlocked, repositoryError: repositoryStatus?.error,
    isBootstrapReady, plannerRunning,
    active: active || isPlanning || backendPlanning, foregroundGeneration, publishRunReceipt, resumeAcceptedConversation,
  });

  const withdrawMessages = async (owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) => {
    const view = snapshots.getView();
    if (owner.runId !== state.runId || owner.runId !== view.runId || !canDispatchFrom(permissionSource(state), view)) {
      throw new Error(t("执行记录与请求不匹配"));
    }
    const generation = foregroundGeneration.current;
    const result = await conversation.withdrawMessages(owner, requestId, queued);
    publishRunReceipt(result.snapshot, { runId: owner.runId, generation }, { mode: "composer" });
    return result.messages;
  };

  return {
    withdrawMessages: useStableCallback(withdrawMessages),
    send: useStableCallback(handleSendMessage), edit: handleEditMessageSubmit,
    switchVersion: useStableCallback(handleSwitchMessageVersion), retryPlannerReplacement,
  };
}
