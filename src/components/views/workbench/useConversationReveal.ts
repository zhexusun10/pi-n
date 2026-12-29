import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Execution, PlanRouteType } from "../../../types";
import type { ConversationReader } from "../../../services/conversationReader";
import { resolveViewScroll, type ViewScrollState } from "../../../services/conversationScroll";
import { ScrollOperation, createTranscriptLoading } from "../../../services/scrollLifecycle";
import { TRANSCRIPT_REVEAL_FALLBACK_MS } from "../../../services/transcriptPaging";
import { MESSAGE_FADE_MS } from "../../../services/messageAnimations";
import { waitForTranscriptImages } from "./pendingTranscriptImages";

// A short newest reply can leave earlier attempts in view. Their readers
// start only after the newest layout is known. Ignore offscreen prefetches.
function hasPendingVisibleHistory(scroller: HTMLElement, foregroundId: string, loading: ReadonlySet<string>) {
  const view = scroller.getBoundingClientRect();
  const records = scroller.querySelectorAll<HTMLElement>("[data-deferred-execution-id], [data-execution-id]");
  // Records are in chronological order. Stop above the viewport rather
  // than measuring every stub in a long conversation.
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    const id = record.dataset.executionId;
    if (id && (id === foregroundId || !loading.has(id))) continue;
    const rect = record.getBoundingClientRect();
    if (!rect.height) continue;
    if (rect.bottom <= view.top) break;
    if (rect.top < view.bottom) return true;
  }
  return false;
}

export interface RevealOptions {
  currentRunKey: string;
  foregroundExecution?: Pick<Execution, "id" | "status">;
  routeType: PlanRouteType;
  hasSelectedNode: boolean;
  showExecutionRecords: boolean;
  savedPlannerCount: number;
  savedPlannerKey: string;
  useSavedPlanner: boolean;
  readySavedPlannerViewKey: string;
  extendsReadyPlannerHistory: boolean;
}

export function useConversationReveal(reader: ConversationReader, saved: ViewScrollState | undefined,
  key: string, generation: number, reduceMotion: boolean | null, collapsed: ReadonlySet<string>, options: RevealOptions) {
  const { foregroundExecution: foreground, routeType, hasSelectedNode, showExecutionRecords, savedPlannerCount,
    savedPlannerKey, useSavedPlanner, readySavedPlannerViewKey, extendsReadyPlannerHistory } = options;
  const loading = useMemo(createTranscriptLoading, [reader]);
  const { executions: loadingExecutionIds, planner } = useSyncExternalStore(loading.subscribe, loading.getSnapshot, loading.getSnapshot);
  const initialFillPending = loadingExecutionIds.size > 0 || planner;
  reader.filling = initialFillPending;
  const [ready, setReady] = useState<ConversationReader | null>(null);
  const isConversationReady = ready === reader;
  const [readyExecution, setReadyExecution] = useState<object>();
  const [timeout, setTimeoutFor] = useState<object>();
  const foregroundExecutionId = foreground?.id;
  const attempt = useMemo(() => ({ reader, foregroundExecutionId }), [reader, foregroundExecutionId]);
  const foregroundExecutionReady = readyExecution === attempt;
  const waiting = !!foregroundExecutionId && !foregroundExecutionReady &&
    !(hasSelectedNode && showExecutionRecords && collapsed.has(foregroundExecutionId));
  const timedOut = timeout === attempt;
  const allowDeferredHistory = !waiting || timedOut;
  const savedPlannerViewKey = JSON.stringify([key, generation, savedPlannerKey]);
  const needsPlanner = !hasSelectedNode && routeType !== "serial" && savedPlannerCount > 0 && useSavedPlanner;
  const plannerReady = !needsPlanner || readySavedPlannerViewKey === savedPlannerViewKey || extendsReadyPlannerHistory;
  const executionReady = foreground?.status === "running" || allowDeferredHistory;
  // An outgoing transcript may disappear for one commit during an edit.
  // Save the last reader offset before the replacement clamps scrollTop.
  reader.lifecycle.captureExecution(foregroundExecutionId,
    reader.reading.current && !reader.preparing ? reader.lastTop : null);

  const syncPosition = useCallback(() => {
    const el = reader.scrollRef.current;
    if (!el || reader.lifecycle.suppressed) return;
    const resolved = resolveViewScroll(saved, el.scrollHeight);
    if (reader.unrun) el.scrollTop = 0;
    else if (resolved.restoreSaved && reader.lifecycle.canRestoreView) el.scrollTop = resolved.scrollTop;
    else if (reader.follows()) el.scrollTop = el.scrollHeight;
    reader.recordPosition(el);
  }, [reader, saved]);

  const current = useRef(attempt);
  current.current = attempt;
  const handleExecutionOutputReady = useCallback((id: string) => {
    if (current.current !== attempt || id !== attempt.foregroundExecutionId) return;
    syncPosition();
    setReadyExecution(attempt);
  }, [attempt, syncPosition]);

  // The newest record and visible earlier records share one deadline.
  const needsDeadline = !!foregroundExecutionId && (!isConversationReady || waiting);
  useEffect(() => {
    if (!needsDeadline) return;
    const timer = setTimeout(() => setTimeoutFor(attempt), TRANSCRIPT_REVEAL_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [attempt, needsDeadline]);

  const reveal = useRef<ScrollOperation | null>(null);
  // A replacement can arrive while images from the retiring turn still decode.
  useLayoutEffect(() => () => reveal.current?.end("replaced"), [attempt, savedPlannerViewKey]);
  useLayoutEffect(() => {
    const el = reader.scrollRef.current;
    if (!el) return;
    const initial = new ScrollOperation();
    reader.preparing = true;
    reader.setReading(reader.reading.current);
    syncPosition();
    reader.showButton(false);
    initial.frame(syncPosition);
    return () => {
      initial.end("dispose");
      reveal.current?.end("dispose");
    };
  }, [reader]);

  useLayoutEffect(() => {
    const el = reader.scrollRef.current;
    if (!el || isConversationReady || !plannerReady || !executionReady || reveal.current?.active) return;
    syncPosition();
    if (foregroundExecutionId && !timedOut && hasPendingVisibleHistory(el, foregroundExecutionId, loadingExecutionIds)) return;
    const operation = reveal.current = new ScrollOperation();
    const commit = () => {
      operation.end();
      syncPosition();
      reader.preparing = false;
      reader.showButton(false);
      setReady(reader);
    };
    // Image decoding can change the initial position after layout. Unmounting
    // revokes both the observer and any queued frame for this visit.
    operation.frame(() => {
      syncPosition();
      if (!waitForTranscriptImages(el, operation.guard(() => {
        syncPosition();
        operation.frame(commit);
      }), cleanup => operation.onEnd(cleanup))) operation.frame(commit);
    });
  }, [reader, attempt, savedPlannerViewKey, isConversationReady, plannerReady, executionReady, syncPosition,
    foregroundExecutionId, timedOut, loadingExecutionIds]);

  // The first local message already has its own entrance. Keep measuring
  // layout normally, but don't hide the handoff behind the history fade.
  const opening = generation === 0 && options.currentRunKey.startsWith("pending-");
  const conversationRevealStyle: React.CSSProperties = {
    opacity: opening || isConversationReady ? 1 : 0,
    transition: isConversationReady && !reduceMotion
      ? `opacity ${MESSAGE_FADE_MS}ms cubic-bezier(0.4, 0, 0.2, 1), var(--scrollbar-fade)` : "none",
  };
  return {
    loadingExecutionIds,
    conversation: { isConversationReady, initialFillPending, conversationRevealStyle, allowDeferredHistory,
      handleExecutionOutputReady, handleExecutionLoadingChange: loading.setExecution },
    node: { foregroundExecutionId, foregroundExecutionReady },
    main: { savedPlannerViewKey, setPlannerHistoryLoading: loading.setPlanner },
  };
}
