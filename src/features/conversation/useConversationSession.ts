import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useConversationTranscriptCache } from "../../hooks/useConversationTranscriptCache";
import { steerRollbackKey } from "../../lib/steerDelivery";
import { resetPresentedCardIds } from "../../services/cardAnimations";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import { ComposerDrafts, RunComposerDrafts } from "../../services/composerDrafts";
import { clearLandingDraft, LandingGoal, landingDraftKey, openLandingDraft } from "../../services/landingDraft";
import { isTauriDesktop } from "../../services/apiBase";
import { initialPlannerStream } from "../../services/plannerStream";
import { runtimeService } from "../../services/runtime";
import { workspaceKey } from "../../services/workspaceConversations";
import { emptySnapshot, type ChatMessage, type PlanningSummary, type Snapshot } from "../../types";
import { parseMessageAttachmentsAndText } from "../../utils/attachmentUtils";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { RunOperations } from "./useRunOperations";

/** Owns transient turns, editor state and drafts across navigation. */
export function useConversationSession(state: Snapshot, operations: RunOperations, planner: PlannerSession,
  dataPath: string) {
  const { index, config, snapshots, runNavigation, setError } = operations;
  const { goal, setGoal, setSelected, recoveredPlanning, plannerRunId, stream, setPlannerStream, setRouteType, setPlanMode } = planner;
  const setState = snapshots.updateView;
  const workbenchIdentityRef = useRef({ runId: "", key: "initial" });
  const landingComposerDraftsRef = useRef(new ComposerDrafts());
  const runDrafts = useMemo(() => new RunComposerDrafts(dataPath), [dataPath]);
  const [landingGoal] = useState(() => new LandingGoal(config.repository));
  useEffect(() => {
    landingGoal.set(openLandingDraft(config.repository, landingComposerDraftsRef.current));
    window.addEventListener("pagehide", landingGoal.flush);
    window.addEventListener("blur", landingGoal.flush);
    document.addEventListener("visibilitychange", landingGoal.flush);
    return () => {
      landingGoal.flush();
      window.removeEventListener("pagehide", landingGoal.flush);
      window.removeEventListener("blur", landingGoal.flush);
      document.removeEventListener("visibilitychange", landingGoal.flush);
    };
  }, [config.repository, landingGoal]);
  const handleLandingGoalChange = useCallback((val: string) => {
    landingGoal.edit(config.repository, val, isTauriDesktop());
  }, [config.repository, landingGoal]);
  const [sessionEntries, setSessionEntries] = useState<ChatMessage[]>([]);
  // Keep optimistic turns scoped to their Run while navigating away. Planner
  // steer turns may not have reached the durable JSONL when the user goes home.
  const messagesByRunRef = useRef(new Map<string, ChatMessage[]>());
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const [editPrefillText, setEditPrefillText] = useState<string>("");
  // Steer cards the user rolled back by pausing. Their text returned to the
  // composer, so the durable `Steered` event must not render the card again.
  const [rolledBackSteers, setRolledBackSteers] = useState<Record<string, string[]>>({});
  const handleRollbackSteers = useCallback((keys: string[]) => {
    if (keys.length === 0) return;
    const rolledBack = new Set(keys);
    // Drop the optimistic card; the durable `Steered` event is filtered by the
    // same key inside the workbench.
    setSessionEntries(prev => {
      const next = prev.filter(message => {
        const key = steerRollbackKey(message);
        return !key || !rolledBack.has(key);
      });
      return next.length === prev.length ? prev : next;
    });
    setRolledBackSteers(prev => {
      const runId = state.runId;
      const merged = new Set([...(prev[runId] ?? []), ...keys]);
      return { ...prev, [runId]: [...merged] };
    });
  }, [state.runId]);
  const rolledBackSteerKeys = useMemo(
    () => new Set(rolledBackSteers[state.runId] ?? []),
    [rolledBackSteers, state.runId]);
  // Planner steer requests whose send was rejected and whose text went back to
  // the composer. Their durable submission must not rebuild the card as a
  // second copy of that draft. Request IDs are unique, so this stays
  // conversation-independent while the page lives.
  const [revertedPlannerSteers, setRevertedPlannerSteers] = useState<ReadonlySet<string>>(() => new Set());

  const resetSessionMessages = useCallback(() => {
    resetPresentedCardIds();
    setSessionEntries([]);
    setEditingMessage(null);
    setEditPrefillText("");
  }, []);
  // Only the current card's fallback title can affect this transcript.
  const knownGoal = state.originalGoal || goal || state.planning?.goal || recoveredPlanning?.goal;
  const fallbackRunId = !knownGoal && !sessionEntries.length ? state.runId : "";
  const fallbackLabel = useSyncExternalStore(index.subscribe, () => fallbackRunId && index.getSnapshot().runLabels[fallbackRunId]);
  const initialGoal = knownGoal || fallbackLabel;
  const effectiveMessages = useMemo<ChatMessage[]>(() => {
    if (sessionEntries.length > 0) return sessionEntries;
    // Transferred Direct openings keep their images on the routing event,
    // not in a Planner turn. Never substitute the branch title for an image.
    const inheritedImages = state.planType === "graph"
      ? state.events.find(event => event.type === "routed" && event.images?.length)?.images : undefined;
    // A restored image-only Planner opening lives in the durable transcript.
    // Reserve its slot so neither the sidebar title nor a later follow-up becomes the header.
    const imageOnly = state.planType === "graph" && !state.originalGoal && state.events.some(event =>
      (event.type === "planner_conversation_edited" && event.first_turn && event.instruction === "") ||
      (["created", "planning_started", "planning_failed"].includes(event.type) && event.planning?.goal === ""));
    if (initialGoal || imageOnly || inheritedImages) {
      return [
        {
          id: "msg-initial-goal",
          parentId: null,
          role: "user",
          text: inheritedImages ? state.originalGoal : imageOnly ? "" : initialGoal,
          images: inheritedImages,
        },
      ];
    }
    return [];
  }, [sessionEntries, initialGoal, state.planType, state.originalGoal, state.events]);

  // 开始编辑消息
  const handleStartEditMessage = useCallback((msg: ChatMessage) => {
    setEditingMessage(msg);
    // 剥离可能存在的 [@node] 格式前缀与附件块以便用户编辑纯指令
    const parsed = parseMessageAttachmentsAndText(msg.text, msg.files, msg.images);
    const cleanText = parsed.cleanText.replace(/^\[@[^\]]+\]\s*/, "");
    setEditPrefillText(ambientHookSummary(cleanText));
  }, []);

  const handleCancelEditMessage = useCallback(() => {
    setEditingMessage(null);
    setEditPrefillText("");
  }, []);
  useConversationTranscriptCache(planner.transcriptRunId);

  const replaceProvisionalRunId = (oldId: string, newId: string, label: string, repository: string) => {
    if (snapshots.isDeleted(newId)) return;
    snapshots.indicators.transferLocalWork(oldId, newId);
    index.replaceProvisional(oldId, newId, label, repository);
    runDrafts.promote(oldId, newId);
    const cached = messagesByRunRef.current.get(oldId);
    if (cached) {
      messagesByRunRef.current.set(newId, cached.map(msg => ({ ...msg, runId: newId })));
      messagesByRunRef.current.delete(oldId);
    }
    // A detached receipt still owns its cache, not the visible frame queue.
    // Even a no-op immediate stream update drains the other Run's queued text.
    if (snapshots.getView().runId !== oldId) return;
    if (workbenchIdentityRef.current.runId === oldId) {
      workbenchIdentityRef.current = { ...workbenchIdentityRef.current, runId: newId };
    }
    setState(prev => ({ ...prev, runId: newId }));
    if (stream.getSnapshot().runId === oldId) setPlannerStream(prev => ({ ...prev, runId: newId }));
    setSessionEntries((prev) => {
      if (!prev.some(msg => msg.runId === oldId)) return prev;
      const updated = prev.map(msg => msg.runId === oldId ? { ...msg, runId: newId } : msg);
      messagesByRunRef.current.set(newId, updated);
      return updated;
    });
  };

  const removeProvisionalRunId = (provisionalId: string, failureSummary?: PlanningSummary) => {
    index.remove(new Set([provisionalId]));
    runDrafts.remove(provisionalId);
    messagesByRunRef.current.delete(provisionalId);
    if (snapshots.getView().runId !== provisionalId) return;
    // Keep a failed foreground attempt visible; an aborted one returns home.
    setState(prev => failureSummary ? {
      ...prev,
      runId: "",
      planningId: "",
      planType: failureSummary.planType === "graph" || failureSummary.planType === "serial" ? failureSummary.planType : prev.planType,
      planning: failureSummary,
      phase: "planning_failed",
    } : emptySnapshot);
    if (stream.getSnapshot().runId === provisionalId) setPlannerStream(initialPlannerStream);
    setSessionEntries(prev => prev.filter(msg => msg.runId !== provisionalId));
  };

  const detachForeground = (repository: string) => {
    const runId = plannerRunId || state.runId;
    if (runId && !snapshots.isDeleted(runId) && sessionEntries.length) messagesByRunRef.current.set(runId, sessionEntries);
    operations.leave();
    return planner.detach(repository);
  };

  const showHome = (repository: string, { preserveError = false } = {}) => {
    resetSessionMessages();
    setState(emptySnapshot);
    setPlannerStream(initialPlannerStream);
    setRouteType("undecided");
    setPlanMode("serial");
    landingGoal.flush();
    landingGoal.set(openLandingDraft(repository, landingComposerDraftsRef.current));
    setGoal("");
    setSelected("");
    if (!preserveError) setError("");
  };

  const restoreConversationEntries = (id: string) => {
    setSessionEntries(messagesByRunRef.current.get(id) ?? []);
    setEditingMessage(null);
    setEditPrefillText("");
  };

  // Called only after backend acknowledgement or an authoritative not-found
  // read. A stale workspace hint is not evidence that a Run was deleted.
  const forgetRuns = (ids: ReadonlySet<string>, owner?: string) => {
    for (const id of ids) {
      runNavigation.cancel(id);
      snapshots.remove(id);
      messagesByRunRef.current.delete(id);
      runDrafts.remove(id);
    }
    setRolledBackSteers(previous => {
      if (!Object.keys(previous).some(id => ids.has(id))) return previous;
      return Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.has(id)));
    });
    index.remove(ids, owner);
  };

  const clearWorkspaceDraft = (repository: string) => {
    const key = landingDraftKey(repository);
    const drafts = landingComposerDraftsRef.current;
    landingGoal.flush();
    clearLandingDraft(repository);
    drafts.clearAttachments(key);
    for (const mode of ["serial", "graph"]) {
      const draftKey = ComposerDrafts.extensionKey(key, mode);
      const instance = drafts.extensionDraftIds.get(draftKey);
      drafts.extensionDraftIds.delete(draftKey);
      if (instance) void runtimeService.extensionCommand({ operation: "release", repository, instance }).catch(() => {});
    }
  };

  // Change the view identity only when the target snapshot is accepted, not
  // when navigation begins. Otherwise the old Conversation remounts and flashes
  // while its replacement's metadata is still in flight.
  if (workbenchIdentityRef.current.runId !== state.runId) {
    workbenchIdentityRef.current = { runId: state.runId, key: state.runId ? `workbench:${state.runId}` : "initial" };
  }

  const composerDrafts = runDrafts.forRun(state.runId, workspaceKey(config.repository));
  return {
    landingGoal, handleLandingGoalChange, landingComposerDraftsRef, composerDrafts,
    sessionEntries, setSessionEntries, effectiveMessages, messagesByRunRef, workbenchKey: workbenchIdentityRef.current.key,
    editingMessage, setEditingMessage, editPrefillText, setEditPrefillText, handleStartEditMessage, handleCancelEditMessage,
    handleRollbackSteers, rolledBackSteerKeys, revertedPlannerSteers, setRevertedPlannerSteers,
    detachForeground, showHome, restoreConversationEntries, resetSessionMessages, replaceProvisionalRunId,
    removeProvisionalRunId, forgetRuns, clearWorkspaceDraft,
  };
}

export type ConversationSession = ReturnType<typeof useConversationSession>;
