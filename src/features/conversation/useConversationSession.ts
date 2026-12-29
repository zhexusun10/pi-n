import type { EditSession } from "./application/editSession";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useConversationTranscriptCache } from "../../hooks/useConversationTranscriptCache";
import { resetPresentedCardIds } from "../../services/cardAnimations";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import { ComposerDrafts, RunComposerDrafts } from "../../services/composerDrafts";
import { LandingGoal, landingDraftKey } from "../../services/landingDraft";
import { isTauriDesktop } from "../../services/desktopPlatform";
import { useWorkbenchRefs } from "../../hooks/useWorkbenchSession";
import { workspaceKey } from "../../services/workspaceConversations";
import { emptySnapshot, type ChatMessage, type PlanMode, type Snapshot } from "../../types";
import { parseMessageAttachmentsAndText } from "../../utils/messageAttachments";
import type { ConversationWorkbench } from "./useConversationWorkbench";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "./application/runPublication";

interface SessionInputs extends RunContext {
  foreground: Pick<RunForeground, "runNavigation" | "retire" | "setError">;
  workbench: ConversationWorkbench;
  fallbackRunId?: string;
  fallbackGoal?: string;
  onDetach(repository: string): void;
  onSelect(pending?: { runId: string; mode: PlanMode }): void;
  closeDialogs: () => void;
}

export const workbenchKeyFor = (runId: string) => runId ? `workbench:${runId}` : "initial";

/** Owns transient turns, editor state and drafts across navigation. */
export function useConversationSession(state: Snapshot, inputs: SessionInputs, dataPath: string) {
  const { index, config, snapshots, foreground, closeDialogs, workbench } = inputs;
  const { runNavigation, setError } = foreground;
  const { goal, setGoal, setSelected, setRouteType, setPlanMode, starts } = workbench;
  const transcriptRunId = state.runId || inputs.fallbackRunId || "";
  const setState = snapshots.updateView;
  const workbenchIdentityRef = useRef({ runId: "", key: "initial" });
  const workbenchRefs = useWorkbenchRefs();
  const landingComposerDraftsRef = useRef(new ComposerDrafts());
  const runDrafts = useMemo(() => new RunComposerDrafts(dataPath), [dataPath]);
  const [landingGoal] = useState(() => new LandingGoal(config.repository));
  useEffect(() => {
    landingGoal.open(config.repository, landingComposerDraftsRef.current);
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
  const [editor, setEditor] = useState<{ session: EditSession; draft: string } | null>(null);
  const setEditPrefillText = useCallback((draft: string) => {
    setEditor(current => current && current.draft !== draft ? { ...current, draft } : current);
  }, []);
  const resetSessionMessages = useCallback(() => {
    resetPresentedCardIds();
    setSessionEntries([]);
    setEditor(null);
  }, []);
  // Only the current card's fallback title can affect this transcript.
  const knownGoal = state.originalGoal || goal || inputs.fallbackGoal;
  const fallbackRunId = !knownGoal && !sessionEntries.length ? state.runId : "";
  const fallbackLabel = useSyncExternalStore(index.subscribe, () => fallbackRunId && index.getSnapshot().runLabels[fallbackRunId]);
  const initialGoal = knownGoal || fallbackLabel;
  const effectiveMessages = useMemo<ChatMessage[]>(() => {
    if (sessionEntries.length > 0) return sessionEntries;
    // Direct owns the original image bytes. Only a transfer into Compile
    // has its own graph routing image record. A sidebar label is not input.
    const inheritedImages = state.planType === "serial"
      ? state.events[0]?.type === "direct_opened" ? state.events[0].images : undefined
      : state.events.find(event => event.type === "routed" && event.images?.length)?.images;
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
  const handleStartEditMessage = useCallback((session: EditSession) => {
    const msg = session.message;
    const { cleanText } = parseMessageAttachmentsAndText(msg.text, msg.files, msg.images);
    setEditor({ session, draft: ambientHookSummary(cleanText) });
  }, []);

  const handleCancelEditMessage = useCallback((expected?: EditSession) => {
    setEditor(current => expected && current?.session !== expected ? current : null);
  }, []);
  useConversationTranscriptCache(transcriptRunId);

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
    // A detached receipt can only promote the matching cached draft.
    if (snapshots.getView().runId !== oldId) return;
    if (workbenchIdentityRef.current.runId === oldId) {
      workbenchIdentityRef.current = { ...workbenchIdentityRef.current, runId: newId };
    }
    setState(prev => ({ ...prev, runId: newId }));
    setSessionEntries((prev) => {
      if (!prev.some(msg => msg.runId === oldId)) return prev;
      const updated = prev.map(msg => msg.runId === oldId ? { ...msg, runId: newId } : msg);
      messagesByRunRef.current.set(newId, updated);
      return updated;
    });
  };

  const removeProvisionalRunId = (provisionalId: string, fallback?: (previous: Snapshot) => Snapshot) => {
    index.remove(new Set([provisionalId]));
    runDrafts.remove(provisionalId);
    messagesByRunRef.current.delete(provisionalId);
    if (snapshots.getView().runId !== provisionalId) return;
    setState(fallback ?? emptySnapshot);
    setSessionEntries(prev => prev.filter(msg => msg.runId !== provisionalId));
  };

  const detachForeground = (repository: string) => {
    const runId = transcriptRunId;
    if (runId && !snapshots.isDeleted(runId) && sessionEntries.length) messagesByRunRef.current.set(runId, sessionEntries);
    foreground.retire();
    closeDialogs();
    starts.detach();
    inputs.onDetach(repository);
  };

  const showHome = (repository: string, { preserveError = false } = {}) => {
    resetSessionMessages();
    setState(emptySnapshot);
    inputs.onSelect();
    setRouteType("undecided");
    // A refused native input can only resume on its original role.
    setPlanMode(workbenchRefs.refused(repository)?.mode ?? "serial");
    landingGoal.open(repository, landingComposerDraftsRef.current);
    setGoal("");
    setSelected("");
    if (!preserveError) setError("");
  };

  const restoreConversationEntries = (id: string, pendingMode?: PlanMode) => {
    inputs.onSelect(pendingMode ? { runId: id, mode: pendingMode } : undefined);
    setSessionEntries(messagesByRunRef.current.get(id) ?? []);
    setEditor(null);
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
    index.remove(ids, owner);
  };

  const clearWorkspaceDraft = (repository: string) => {
    const key = landingDraftKey(repository);
    const drafts = landingComposerDraftsRef.current;
    landingGoal.clear(repository);
    drafts.clearAttachments(key);
    drafts.setImages(key, []);
  };

  // Change the view identity only when the target snapshot is accepted, not
  // when navigation begins. Otherwise the old Conversation remounts and flashes
  // while its replacement's metadata is still in flight.
  if (workbenchIdentityRef.current.runId !== state.runId) {
    workbenchIdentityRef.current = { runId: state.runId, key: workbenchKeyFor(state.runId) };
  }

  const composerDrafts = runDrafts.forRun(state.runId, workspaceKey(config.repository));
  return {
    workbench, transcriptRunId,
    landingGoal, handleLandingGoalChange, landingComposerDraftsRef, composerDrafts, runDrafts, workbenchRefs,
    sessionEntries, setSessionEntries, effectiveMessages, messagesByRunRef, workbenchKey: workbenchIdentityRef.current.key,
    editingMessage: editor?.session, editPrefillText: editor?.draft ?? "", setEditPrefillText, handleStartEditMessage, handleCancelEditMessage,
    detachForeground, showHome, restoreConversationEntries, resetSessionMessages, replaceProvisionalRunId,
    removeProvisionalRunId, forgetRuns, clearWorkspaceDraft,
  };
}

export type ConversationSession = ReturnType<typeof useConversationSession>;
