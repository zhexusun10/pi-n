import { useState } from "react";
import { useConversationEdits } from "../../hooks/useConversationEdits";
import type { StartPlanner } from "../planner/application/launch";
import type { StartDirect } from "../direct/application/launch";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t, localizeError } from "../../i18n";
import { canDispatchFrom, captureDecision, currentObservation, sameVisit, type Decision } from "../../lib/runCapabilities";
import { sameMergerTarget } from "../../lib/actor";
import { selectedMergerTarget, latestMergerFor, mergerTargetFor } from "../../lib/graphNodeIdentity";
import { plannerSteerOwner, requestKey } from "../../lib/steerDelivery";
import { submissionId, type ComposerSubmission } from "./application/submission";
import { deliverExecutionInput, executionSubmission, needsReadBack, recoverQueuedSend } from "./application/executionDelivery";
import { conversationCursor, executionDestination, type ComposerDestination } from "./domain/composerTarget";
import type { QueueOwner, QueuedMessageSelection } from "../../services/composerDrafts";
import { indexConversationBranch } from "../../services/conversationBranch";
import { plannerInputView, resolvePlannerQueue } from "../../services/planningRecovery";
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

export function useMessageActions(state: Snapshot, inputs: MessageInputs,
  planner: Pick<PlannerSession, "isPlanning" | "plannerRunning" | "stream" | "revertPlannerSteer">,
  session: ConversationSession, startPlanGoal: StartPlanner, startDirect: StartDirect, isBootstrapReady: boolean) {
  const { config, snapshots, conversation, index } = inputs;
  const { run, setError, foregroundGeneration, runNavigation } = inputs.foreground;
  const { repositoryBlocked, repositoryStatus, requireRepository } = inputs.repository;
  const { resumeAcceptedConversation, publishRunReceipt } = inputs.receipts;
  const { beginLocalWork, endLocalWork } = snapshots.indicators;
  const { noteRunMessage } = index;
  const { setGoal, routeType, selected, selectedMergerId, setSelectedMergerId,
    backendPlanning, active } = session.workbench;
  const { isPlanning, plannerRunning, revertPlannerSteer } = planner;
  const { sessionEntries, setSessionEntries, effectiveMessages, messagesByRunRef,
    handleCancelEditMessage } = session;

  // A paused Direct follow-up owns both the input write and its automatic
  // resume. A snapshot can acknowledge the input before either reply arrives.
  const [directSend, setDirectSend] = useState<{ runId: string; generation: number; requestId: string }>();
  const visit = foregroundGeneration.current;
  const observed = captureDecision(state, visit);
  const livePlanner = () => isPlanning ? planner.stream.getSnapshot() : undefined;
  const plannerView = (view: Snapshot) => plannerInputView(view, snapshots.latest(view.runId), livePlanner());
  const queueView = routeType === "serial" ? undefined : plannerView(state);
  const plannerSource = queueView && captureDecision(queueView, visit);
  // Recheck the conversation before dispatch, never reselect the attempt.
  // A live send can only reach its captured writer; a passive send must not
  // turn into a steer if a writer appeared while we were preparing it.
  const ownsView = useStableCallback((destination: ComposerDestination, source: Decision) => {
    const visible = snapshots.getView();
    const view = destination.kind === "planner" ? plannerView(visible) : visible;
    if (!view || !sameVisit(source, view, foregroundGeneration.current) || !currentObservation(view, snapshots.latest(view.runId)) ||
        runNavigation.pendingId !== null || snapshots.isDeleted(view.runId) ||
        destination.target.runId !== state.runId || view.runId !== state.runId) return false;
    if (destination.kind === "starting") return routeType === "serial";
    if (destination.kind === "planner" || destination.kind === "revision") {
      if (routeType === "serial" || selected) return false;
      return destination.kind === "planner"
        ? resolvePlannerQueue(view, { stream: livePlanner() })?.planningId === destination.target.planningId
        : !plannerRunning && !view.activityFacts?.plannerRunning && view.planType === "graph";
    }
    const { node } = destination.target;
    const merger = selectedMergerTarget(state, selected, selectedMergerId);
    if (destination.kind === "continue" || (destination.kind === "steer" && destination.role === "merger")) {
      const latest = latestMergerFor(view, destination.target.executionId);
      return routeType === "graph" && !!merger && !!latest?.mergerTarget &&
        sameMergerTarget(merger, latest.mergerTarget) && latest.id === destination.target.executionId &&
        executionDestination(view, "merger", node, latest)?.kind === destination.kind;
    }
    if (merger || selectedMergerId || node !== (routeType === "serial" ? view.graph.nodes[0]?.id : selected)) return false;
    const latest = indexConversationBranch(view).byNode.get(node)?.executions.at(-1);
    const current = executionDestination(view, "task", node, latest);
    if (current?.kind !== destination.kind) return false;
    if (destination.kind !== "intervene") return latest?.id === destination.target.executionId;
    // An idle Direct message addresses a branch, not the previous writer.
    // Submit its original cursor; only the backend can distinguish an
    // intervening append from an edit that retired the branch.
    return view.planType === "serial"
      ? destination.target.branchSequence === source?.version
      : latest?.id === destination.previousId;
  });

  // A lost response permits a scoped refresh, never a second write.
  const readBack = async (runId: string, generation: number) => {
    try {
      const snapshot = await conversation.snapshotForRun(runId);
      if (snapshot.runId !== runId) return;
      publishRunReceipt(snapshot, { runId, generation }, { mode: "composer" });
      return snapshot;
    } catch { return; }
  };

  const handleSendMessage = (val: string, options?: ComposerSubmission): boolean | Promise<boolean> => {
    const sentAt = options?.sentAt ?? performance.now();
    const text = val.trim();
    if (repositoryBlocked) {
      setError(repositoryStatus?.error || t("正在确认项目绑定，请稍后重试。"));
      return false;
    }
    // Synchronous Hook card edits start here. Slash commands and prepared
    // inputs already carry the cursor from before their asynchronous work.
    if (!options && routeType === "serial") {
      const node = state.graph.nodes[0]?.id;
      const branch = indexConversationBranch(state);
      const direct = executionDestination(state, "task", node, branch.byNode.get(node)?.executions.at(-1));
      if (direct) options = submissionId(conversationCursor(state, direct, visit));
    }
    const cursor = options?.cursor;
    const destination = cursor?.destination;
    if (!destination || !options || cursor.runId !== destination.target.runId) return false;
    if (!ownsView(destination, cursor.source)) {
      if (cursor.generation === foregroundGeneration.current && cursor.runId === snapshots.getView().runId) {
        setError(t("操作资格已过期，请刷新后重试。"));
      }
      return false;
    }
    const { kind, target } = destination;
    const { runId } = target;
    if (kind === "starting") {
      setError(t("Direct 会话正在启动，请稍候再追加消息。"));
      return false;
    }
    if (!text && !options.images?.length) return false;
    if (kind === "revision") {
      // A new graph edit is distinct from input to an existing Planner or
      // Merger. Rust checks the addressed writer and its workspace at send.
      if (state.workbench?.blocksEdits) {
        setError(t("发布期间不能修改执行图，请等待发布结束或处理发布失败。"));
        return false;
      }
      // A stale revision is never an opening.
      const submission = startPlanGoal({ goal: text, options, source: cursor.source, target: { kind: "revision", runId } });
      return options.commandInstance ? submission.completion : submission.accepted;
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
    if (kind !== "planner") return run(async () => {
      const { node } = target;
      const startsWork = kind === "continue" || (kind === "intervene" && state.nodes[node]?.intervention === "start");
      const direct = kind === "intervene" && routeType === "serial" ? { runId, generation, requestId: id } : undefined;
      if (direct) setDirectSend(direct);
      const workToken = startsWork ? Symbol(kind) : null;
      if (workToken) beginLocalWork(workToken, runId);
      try {
        await requireRepository(state.config?.repository || config.repository);
        if (!isCurrent() || !ownsView(destination, cursor.source)) { updateBridge("remove"); return false; }
        const bindTiming = startsWork && kind === "intervene"
          ? dispatchTiming(routeType === "serial" ? "direct" : "node", sentAt) : undefined;
        const delivery = await deliverExecutionInput(conversation, destination, message, options,
          async () => await readBack(runId, generation) ?? snapshots.latest(runId));
        if (delivery.outcome === "rejected") {
          updateBridge("remove");
          if (isCurrent()) setError(delivery.message);
          return false;
        }
        // Keep the original bubble for reconciliation. Only a proven
        // rejection can restore the draft or report a send failure.
        if (delivery.outcome === "unknown") {
          // Unlike a live steer, a passive follow-up looks like a normal user turn.
          if (kind === "intervene" && isCurrent()) {
            setError(t("无法确认消息是否已发送。请先刷新对话，避免重复发送。"));
          }
          return true;
        }
        const { receipt, sent: accepted, recovered } = delivery;
        // A read-back can prove the exact intervention even when the write
        // reply was lost. Only a retained new turn can release the original
        // pause; a queued message or a steer cannot authorize a resume.
        const intervention = kind === "intervene" && accepted?.type === "invalidated" && accepted.human &&
          !receipt.executionHistory?.removedInputSequences.includes(accepted.sequence);
        if (recovered && kind !== "continue" && !intervention) return true;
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
        // Queued input must not wake a paused Run. For other instructions,
        // resume is best-effort: failure cannot undo the accepted message.
        if (kind === "continue") {
          updateBridge("remove");
          // An exact retry can return a newer Run projection. Never resume
          // or select a replacement writer on the strength of this opening.
          const current = snapshots.latest(runId) ?? receipt;
          const latest = latestMergerFor(current, target.executionId);
          if (accepted && accepted.execution_id !== latest?.id) return true;
        }
        const resume = kind === "continue" || intervention || (kind === "steer" && accepted);
        const snapshot = resume && cursor.resume && cursor.recoverySequence
          ? await resumeAcceptedConversation(receipt, generation, { runId, recoverySequence: cursor.recoverySequence }, cursor.resume) : receipt;
        if (kind === "continue" && isCurrent() && selectedMergerId === target.executionId) {
          const next = latestMergerFor(snapshot, target.executionId);
          if (next && next.id !== target.executionId && (!accepted || next.id === accepted.execution_id)) {
            setSelectedMergerId(next.id);
          }
        }
        return true;
      } catch (error) {
        updateBridge("remove");
        throw error;
      } finally {
        if (direct) setDirectSend(current => current === direct ? undefined : current);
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
      try {
        if (!isCurrent() || !ownsView(destination, cursor.source)) { reject(); return false; }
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
        snapshot = await readBack(runId, generation);
      }
      const latest = plannerSteerReceipt(snapshots.latest(runId), target, id);
      const receipt = latest.recorded ? latest : plannerSteerReceipt(snapshot, target, id);
      if (!receipt.recorded) {
        updateBridge("unknown");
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
      // Keep its local row until that view sees the scoped event; never
      // offer the draft or a queue action on the strength of a lost reply.
      if (!isCurrent()) updateBridge(receipt.status === "unknown" ? "unknown" : "remove");
      return true;
    }, { acceptWhenDetached: true });
  };

  const { handleEditMessageSubmit, retryPlannerReplacement } = useConversationEdits({
    conversation, connection: snapshots.connection, state, routeType, setSelectedMergerId, sessionEntries, effectiveMessages,
    ownsEdit: (session, cursor) => {
      const view = snapshots.getView();
      if (runNavigation.pendingId !== null || view.runId !== session.runId || snapshots.isDeleted(session.runId)) return false;
      if (!view.runId) return session.target.kind === "fresh";
      if (!sameVisit(cursor.source, view, foregroundGeneration.current) || !currentObservation(view, snapshots.latest(view.runId))) return false;
      if (session.target.kind === "planner" && !view.capabilities?.editPlanner.allowed) return false;
      if (session.routeType !== "graph") return true;
      const merger = selectedMergerTarget(state, selected, selectedMergerId);
      if (session.target.kind === "merger") {
        const writer = mergerTargetFor(view, session.target.executionId);
        return !!merger && !!writer && sameMergerTarget(merger, writer);
      }
      if (session.target.kind === "node") return !merger && !selectedMergerId && selected === session.target.selector.node;
      return session.target.kind === "unavailable" || !selected;
    },
    setSessionEntries, setGoal, setError, cancelEdit: handleCancelEditMessage, startPlanGoal, startDirect, run,
    requireRepository, repository: config.repository, repositoryBlocked, repositoryError: repositoryStatus?.error,
    isBootstrapReady, plannerRunning,
    active: active || isPlanning || backendPlanning, foregroundGeneration, publishRunReceipt, resumeAcceptedConversation,
  });

  const withdrawMessages = async (owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) => {
    const visible = snapshots.getView();
    const view = owner.planningId ? plannerView(visible) : visible;
    // A selected queue item has a stable ID. Whole-queue operations do not.
    const ownsQueue = queued ? sameVisit : canDispatchFrom;
    if (!view || runNavigation.pendingId !== null || snapshots.isDeleted(owner.runId) || owner.runId !== state.runId ||
        !currentObservation(view, snapshots.latest(view.runId)) ||
        !ownsQueue(owner.planningId ? plannerSource : observed, view, foregroundGeneration.current) ||
        (owner.planningId && owner.planningId !== resolvePlannerQueue(view, { stream: livePlanner() })?.planningId)) {
      throw new Error(t("执行记录与请求不匹配"));
    }
    const generation = foregroundGeneration.current;
    const connection = snapshots.connection;
    const result = await conversation.withdrawMessages(owner, requestId, queued).catch(async error => {
      // A withdrawal needs its own draft receipt, not evidence of delivery.
      if (queued?.action !== "send") throw error;
      const snapshot = await recoverQueuedSend(error, conversation, owner, queued.id, connection, snapshots.isDeleted);
      return { snapshot, messages: [] };
    });
    if (result.snapshot) publishRunReceipt(result.snapshot, { runId: owner.runId, generation }, { mode: "composer" });
    else void readBack(owner.runId, generation);
    return result.messages;
  };

  return {
    withdrawMessages,
    pendingDirectRequestId: directSend?.generation === visit && directSend.runId === state.runId ? directSend.requestId : undefined,
    send: useStableCallback(handleSendMessage), edit: handleEditMessageSubmit,
    retryPlannerReplacement,
  };
}
