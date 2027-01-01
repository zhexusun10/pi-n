import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { getConversationViewport } from "./AnimatedDisclosure";
import { useConversationFindSource } from "../hooks/useConversationFindSource";
import { estimateTranscriptRowHeight, FOLDED_CARD_HEIGHT, retainedRowAnchor, rowAt, rowOffsets, visibleRows } from "../services/transcriptLayout";
import { shareJson } from "../services/structuralSharing";
import { scrollPixelStep } from "../services/pixelQuantization";
import { HistoryRow } from "../services/cardAnimations";
import { ScrollOperation } from "../services/scrollLifecycle";
import { FOLLOW_LATEST_EVENT, LATEST_SCROLL_STEP_EVENT, TRANSCRIPT_CONTENT_GROWTH_EVENT, TRANSCRIPT_READING_TARGET_EVENT, TRANSCRIPT_SCROLL_ADJUSTED_EVENT, isNestedScrollGesture, isScrollbarPointer, observeScrollGestures, transcriptPosition, transcriptScrollKey, transcriptReadingTarget, transcriptScrollParent } from "../services/transcriptScroll";
import { observeElementResize } from "../services/sharedResizeObserver";
import {
  cardsTransitionReadingAnchor, getTransitionTailCardLimit, hasActiveCardsTransitionAnchor,
  isAboveActiveCardsTransitionTrigger, syncCardsTransitionAnchorScroll,
} from "./activity-summary/transitionCoordinator";
import { CONVERSATION_BOTTOM_THRESHOLD, distanceFromBottom, gestureAnchorTop, type TranscriptRestoreAnchor } from "../services/conversationScroll";

// Budget for compact rows even when the last measured replies were much taller.
const COMPACT_ROW_HEIGHT = 24;
const SCROLLBACK_BATCH_ROWS = 8;

interface GestureAnchor {
  element: HTMLElement;
  visualTop: number;
  scrollTop: number;
  awaitingScroll: boolean;
}

// A wheel sequence can keep targeting a card after it has scrolled behind
// the composer. Check visibility *before* compensating, using where the row
// would be without reflow: growth above a reader can itself hide the row.
function gesturePosition(gesture: GestureAnchor, parent: HTMLElement, bounds = getConversationViewport(parent)) {
  if (!gesture.element.isConnected) return null;
  const expected = gestureAnchorTop(gesture, parent.scrollTop);
  const rect = gesture.element.getBoundingClientRect();
  if (expected >= bounds.bottom || expected + rect.height <= bounds.top) return null;
  return { top: rect.top, delta: rect.top - expected };
}

const MeasuredListRow = memo(function MeasuredListRow({ id, consecutiveUser, fromHistory, measureElement, rowElements, children }: {
  id: string; consecutiveUser: boolean; fromHistory: boolean; measureElement: (id: string, element: HTMLElement, entry?: ResizeObserverEntry) => void;
  rowElements: React.MutableRefObject<Map<string, HTMLElement>>; children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A live batch can outgrow the window before some of its cards ever mount.
  // Growing them from zero on scrollback would move every row below them.
  const [historyMount] = useState(fromHistory);
  useLayoutEffect(() => {
    const element = ref.current!;
    rowElements.current.set(id, element);
    measureElement(id, element);
    const unobserve = observeElementResize(element, entry => {
      if (rowElements.current.get(id) === element) measureElement(id, element, entry);
    });
    return () => {
      unobserve();
      if (rowElements.current.get(id) === element) rowElements.current.delete(id);
    };
  }, [id, measureElement, rowElements]);
  return <div ref={ref} data-transcript-id={id} data-consecutive-user={consecutiveUser || undefined} style={{ display: "flow-root", minWidth: 0, maxWidth: "100%" }}>
    {historyMount ? <HistoryRow.Provider value={true}>{children}</HistoryRow.Provider> : children}
  </div>;
});

function rowHeightKind(id: string): string {
  if (id.startsWith("summary_")) return "summary";
  if (id.startsWith("think_")) return "think";
  if (id.startsWith("compact_") || id.startsWith("planner_compact_")) return "compaction";
  if (id.startsWith("divider_")) return "divider";
  if (id.startsWith("tool") || id.startsWith("call_")) return "tool";
  if (id.startsWith("err_") || id.startsWith("system_")) return "error";
  if (id.startsWith("user_") || id.startsWith("session_user_")) return "user";
  if (id.startsWith("text_")) return "text";
  return "other";
}

/** Window document-flow rows using the *shared parent's* viewport, not a private scroll area.
 * The conversation remains responsible for following output and revealing expanded cards.
 */
export function VirtualizedList<T extends { id: string; type?: string; role?: string; defaultExpanded?: boolean; summaryItems?: { id: string }[] }>({ items, renderRow, gap = 0, overscan = 16, transitionPhase = "idle", sourceStarts = [], rowHeights, restoreAnchor, onRestoreScroll, onDeferredReveal }: {
  items: T[]; renderRow: (item: T, index: number, allowTransition?: boolean) => React.ReactNode; gap?: number;
  overscan?: number;
  transitionPhase?: "idle" | "collapsing" | "expanding";
  sourceStarts?: Array<{ source: string; index: number }>;
  /** View-owned measurements survive a temporary unmount of this list. */
  rowHeights?: Map<string, number>;
  restoreAnchor?: TranscriptRestoreAnchor;
  onRestoreScroll?: (scrollTop: number | null) => void;
  /** Replace a deferred history stub before measuring the shared viewport. */
  onDeferredReveal?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const parentRef = useRef<HTMLElement | null>(null);
  const heights = useRef(rowHeights ?? new Map<string, number>());
  const rowElements = useRef(new Map<string, HTMLElement>());
  // A saved pixel position is only an estimate after a resize or remount. Keep
  // the actual row mounted and align it as its neighbours are remeasured.
  const restoreRef = useRef(restoreAnchor ?? null);
  const onRestoreScrollRef = useRef(onRestoreScroll);
  onRestoreScrollRef.current = onRestoreScroll;
  const [heightVersion, setHeightVersion] = useState(0);
  const measuredRevisionRef = useRef(0);
  const committedOffsetsRevisionRef = useRef(0);
  const resizedRevisionRef = useRef(0);
  const committedResizedRevisionRef = useRef(0);
  const flushScheduled = useRef(false);
  const syncFlushScheduled = useRef(false);
  const deferredHeightRafRef = useRef<number | null>(null);
  const mounted = useRef(false);
  const frame = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 600, hasScroller: true });
  const lastViewportRef = useRef(viewport);
  lastViewportRef.current = viewport;
  const liveTopRef = useRef<number | null>(null);
  const dispatchingScrollAdjustedRef = useRef(false);
  const dispatchScrollAdjusted = useCallback((scroller: HTMLElement) => {
    dispatchingScrollAdjustedRef.current = true;
    try {
      scroller.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
    } finally {
      dispatchingScrollAdjustedRef.current = false;
    }
  }, []);
  // Seed unmeasured rows from the initial window and newly loaded pages.
  // Once reading starts, updating the averages must never move the top spacer.
  const kindHeightStatsRef = useRef(new Map<string, { sum: number; count: number }>());
  const statsHeightsRef = useRef(new Map<string, number>());
  const frozenEstimatesRef = useRef(new Map<string, number>());
  // Track ONLY live post-mount ResizeObserver height deltas on already-mounted
  // rows so Commit #2 never double-compensates newly mounted rows whose initial
  // estimate-to-actual height delta was already handled by rangePrependAnchor.
  const pendingResizeDeltasRef = useRef(new Map<string, number>());

  const measure = useCallback((id: string, height: number, sync = false, deferToRaf = false, isLiveResize = false) => {
    if (height <= 0 || transitionPhaseRef.current !== "idle") return;
    const existing = heights.current.get(id);
    if (existing !== undefined && Math.abs(existing - height) < 0.25) return;
    if (existing !== undefined && isLiveResize) {
      resizedRevisionRef.current += 1;
      pendingResizeDeltasRef.current.set(
        id,
        (pendingResizeDeltasRef.current.get(id) ?? 0) + (height - existing),
      );
    }
    const kind = rowHeightKind(id);
    const prevForStats = statsHeightsRef.current.get(id);
    // Summary headers have a fixed height. An individually expanded group
    // must not inflate the estimate for every unseen collapsed strip.
    if (kind !== "summary" && (prevForStats !== undefined || statsHeightsRef.current.size < 400)) {
      const stats = kindHeightStatsRef.current.get(kind) ?? { sum: 0, count: 0 };
      if (prevForStats !== undefined) {
        stats.sum = Math.max(0, stats.sum - prevForStats) + height;
      } else {
        stats.sum += height;
        stats.count += 1;
      }
      kindHeightStatsRef.current.set(kind, stats);
      statsHeightsRef.current.set(id, height);
    }
    frozenEstimatesRef.current.delete(id);
    heights.current.set(id, height);
    measuredRevisionRef.current += 1;
    if (deferToRaf && !sync && !flushScheduled.current) {
      // In-viewport resize with no active scroll anchor or bottom-follow:
      // avoid synchronous flushSync re-renders on every animation frame.
      if (deferredHeightRafRef.current === null) {
        deferredHeightRafRef.current = requestAnimationFrame(() => {
          deferredHeightRafRef.current = null;
          if (!mounted.current) return;
          if (measuredRevisionRef.current !== committedOffsetsRevisionRef.current) {
            setHeightVersion(value => value + 1);
          }
        });
      }
      return;
    }
    if (deferredHeightRafRef.current !== null) {
      cancelAnimationFrame(deferredHeightRafRef.current);
      deferredHeightRafRef.current = null;
    }
    if (sync) syncFlushScheduled.current = true;
    if (flushScheduled.current) return;
    flushScheduled.current = true;
    queueMicrotask(() => {
      const useSync = syncFlushScheduled.current;
      flushScheduled.current = false;
      syncFlushScheduled.current = false;
      if (!mounted.current) return;
      if (measuredRevisionRef.current === committedOffsetsRevisionRef.current) {
        if (transitionPhaseRef.current === "idle") stabilizingAnchorRef.current = false;
        return;
      }
      if (useSync) {
        // ResizeObserver runs after layout and before paint. Flushing here
        // adjusts scrollTop in the same frame so growing CoT never shifts
        // the answer row below it for a frame before snapping back.
        try { flushSync(() => setHeightVersion(value => value + 1)); }
        catch { setHeightVersion(value => value + 1); }
      } else {
        setHeightVersion(value => value + 1);
      }
    });
  }, []);
  // Markdown writes its DOM in child layout effects. Wait until all siblings
  // have committed before measuring, rather than forcing layout once per row.
  const pendingMounts = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    for (const [id, element] of pendingMounts.current) {
      if (rowElements.current.get(id) === element) measure(id, element.getBoundingClientRect().height || element.offsetHeight);
    }
    pendingMounts.current.clear();
  });
  const measureElement = useCallback((id: string, element: HTMLElement, entry?: ResizeObserverEntry) => {
    if (transitionPhaseRef.current !== "idle") return;
    if (!entry) {
      pendingMounts.current.set(id, element);
      return;
    }
    // Divider animation resizes every mounted row. Read live geometry only for
    // new heights so wrapping text still gets same-frame scroll compensation.
    const observedHeight = entry.borderBoxSize?.[0]?.blockSize;
    if (observedHeight !== undefined && observedHeight === heights.current.get(id)) return;
    const rect = element.getBoundingClientRect();
    const height = rect.height > 0 ? rect.height : element.offsetHeight;
    if (height <= 0) return;
    const parentEl = parentRef.current;
    const needsSync =
      restoreRef.current !== null ||
      readingAnchor.current !== null ||
      stabilizingAnchorRef.current ||
      transitionAnchorRef.current !== null ||
      gestureRowAnchor.current !== null ||
      transcriptPosition(parentEl) === "bottom" ||
      Boolean(
        parentEl && rect.top < parentEl.getBoundingClientRect().top + parentEl.clientTop - 1,
      );
    measure(id, height, needsSync, !needsSync, true);
  }, [measure]);
  const previousIds = useRef<string[]>([]);
  const ids = useMemo(() => shareJson(previousIds.current, items.map(item => item.id)), [items]);
  previousIds.current = ids;
  const pixelStep = scrollPixelStep();
  const { offsets, revision: offsetsRevision, resizeRevision: offsetsResizeRevision } = useMemo(() => ({
    offsets: rowOffsets(ids,
      { get: (id: string) => { const height = heights.current.get(id); return height === undefined ? undefined : height + gap; } },
      (id, index) => {
        let estimated = frozenEstimatesRef.current.get(id);
        if (estimated === undefined) {
          // Expand cards replaces summaries with rows that have no samples yet.
          // Provider IDs are opaque, and an opened body is not a header sample.
          const item = items[index];
          const folded = item.type === "tool_call" || (item.type === "thinking" && item.defaultExpanded === false);
          const fallback = folded ? FOLDED_CARD_HEIGHT : estimateTranscriptRowHeight(id);
          const stats = folded ? undefined : kindHeightStatsRef.current.get(rowHeightKind(id));
          const minimum = Math.min(COMPACT_ROW_HEIGHT, fallback * 0.5);
          estimated = stats && stats.count >= 2
            ? Math.max(minimum, Math.min(fallback * 4, stats.sum / stats.count))
            : fallback;
          frozenEstimatesRef.current.set(id, estimated);
        }
        // Offscreen cards replace summaries in the top spacer at handoff.
        // Match the mounted cards' pixel grid without rounding measured text.
        return Math.round((estimated + gap) / pixelStep) * pixelStep;
      }),
    revision: measuredRevisionRef.current,
    resizeRevision: resizedRevisionRef.current,
  }), [ids, gap, heightVersion, pixelStep]);
  const previousOffsets = useRef(offsets);
  const previousOffsetIds = useRef(ids);
  const previousRangeStartRef = useRef(0);
  const previousRangeEndRef = useRef(0);
  const rangePrependSyncCountRef = useRef(0);
  const syncingViewportScrollRef = useRef(false);
  const latestOffsetsRef = useRef(offsets);
  latestOffsetsRef.current = offsets;
  const latestIdsLengthRef = useRef(ids.length);
  latestIdsLengthRef.current = ids.length;
  const transitionPhaseRef = useRef(transitionPhase);
  const previousTransitionPhaseRef = useRef(transitionPhase);
  transitionPhaseRef.current = transitionPhase;
  // Track which viewport-visible rows participate in a collapse/expand transition
  // so offscreen overscan rows never mount dozens of hidden child cards or force
  // layout work outside the viewport.
  const transitionInitialIdsRef = useRef<Set<string> | null>(null);
  if (previousTransitionPhaseRef.current !== transitionPhase) {
    previousTransitionPhaseRef.current = transitionPhase;
    transitionInitialIdsRef.current = null;
  }
  const transitionAnchorRef = useRef<{ id: string; visualTop: number } | null>(null);
  // Keep the anchor through the subsequent first measurements too. Otherwise
  // new rows initially use estimated heights, then drag the reader on the next
  // microtask when those estimates are replaced by actual heights.
  const readingAnchor = useRef<{ id: string; visualTop: number } | null>(null);
  // Preserve the row the reader actually scrolled over, not necessarily the
  // row at the viewport's top. A still-draining CoT above the answer can grow
  // while both are visible and otherwise push the answer out of the pane.
  const gestureRowAnchor = useRef<GestureAnchor | null>(null);
  const pendingGestureMeasurementRef = useRef(false);
  const restoredScrollTop = useRef<number | null>(null);
  const stabilizingAnchorRef = useRef(false);
  const beforeIds = previousOffsetIds.current;
  // Rows can be inserted anywhere in the list, not only at its very start: a
  // composed Planner conversation pages older bytes of a later revision in
  // below the turn that precedes it, and a serial conversation pages one Node's
  // transcript in the middle of several. Any identity change in the rendered
  // id list means rows were added or removed somewhere, so the reading anchor
  // is recaptured below instead of trusting `ids[0]` alone.
  const structureChanged = beforeIds.length > 0 && ids !== beforeIds;
  const isTailAppendOnly = structureChanged && ids.length > beforeIds.length &&
    beforeIds.every((id, index) => ids[index] === id);
  const prefixChanged = structureChanged && ids[0] !== beforeIds[0];
  if (prefixChanged) {
    stabilizingAnchorRef.current = true;
  }
  const parent = parentRef.current;
  const position = transcriptPosition(parent);
  const followingLatest = position === "latest";
  const readingHistory = position === "history";
  const pinnedToBottom = position === "bottom";

  const externalTransitionAnchor = hasActiveCardsTransitionAnchor();
  if (transitionPhase === "idle") {
    transitionInitialIdsRef.current = null;
  } else if (!externalTransitionAnchor && !pinnedToBottom && !followingLatest && !restoreRef.current && parent && ref.current && transitionAnchorRef.current === null) {
    // Anchor a visible row that survives both collapsed & expanded modes (such
    // as an assistant text or user row) so cards smoothly collapse/expand around
    // the reader's current reading position without vertical jitter.
    const parentBounds = parent.getBoundingClientRect();
    let chosen: { id: string; visualTop: number } | null = null;
    if (structureChanged) {
      const top = parentBounds.top + parent.clientTop - ref.current.getBoundingClientRect().top;
      const retained = retainedRowAnchor(beforeIds, ids, previousOffsets.current, offsets, top, top + parent.clientHeight);
      const row = retained && rowElements.current.get(retained.id);
      if (row && row.isConnected && retained) {
        chosen = { id: retained.id, visualTop: row.getBoundingClientRect().top };
      }
    }
    if (!chosen) {
      let fallback: { id: string; visualTop: number } | null = null;
      const scanStart = Math.max(0, previousRangeStartRef.current);
      const scanEnd = Math.min(ids.length, previousRangeEndRef.current || ids.length);
      for (let index = scanStart; index < scanEnd; index++) {
        const id = ids[index];
        const element = rowElements.current.get(id);
        if (!element || !element.isConnected) continue;
        const rect = element.getBoundingClientRect();
        if (rect.bottom <= parentBounds.top || rect.top >= parentBounds.bottom) continue;
        if (!fallback) fallback = { id, visualTop: rect.top };
        if (!id.startsWith("summary_")) {
          chosen = { id, visualTop: rect.top };
          break;
        }
      }
      if (!chosen) chosen = fallback;
    }
    if (chosen) {
      transitionAnchorRef.current = chosen;
      stabilizingAnchorRef.current = true;
    }
  }

  const keepTransitionAnchor = transitionAnchorRef.current !== null && !pinnedToBottom && !followingLatest;
  let anchor = (!readingHistory && !keepTransitionAnchor && !stabilizingAnchorRef.current) ||
    (parent && !stabilizingAnchorRef.current && !keepTransitionAnchor && restoredScrollTop.current !== null && Math.abs(parent.scrollTop - restoredScrollTop.current) > 1)
    ? null
    : (keepTransitionAnchor ? transitionAnchorRef.current : readingAnchor.current);
  if ((readingHistory || (!externalTransitionAnchor && !pinnedToBottom && !followingLatest && !restoreRef.current)) &&
      structureChanged && !isTailAppendOnly && parent && ref.current) {
    const parentBounds = getConversationViewport(parent);
    const elementRect = ref.current.getBoundingClientRect();
    const top = parentBounds.top - elementRect.top;
    // Lists strictly above the viewport are compensated via `aboveViewportBottom`
    // (or their deferred execution wrapper) so we never fail on an unmounted row
    // or double-compensate with ViewportExecutionHistory.
    if (elementRect.bottom > parentBounds.top + 2 && elementRect.top < parentBounds.bottom) {
      // A history page must preserve the first row it displaced. Live output
      // can also insert a late thought *before* an existing tool. In that
      // case preserve the reader's own row, or the first visible survivor,
      // even when it didn't move. Anchoring the displaced tool pulls older
      // replies out of view by exactly the height of the new card.
      const gesture = gestureRowAnchor.current;
      const targetId = gesture && gesturePosition(gesture, parent, parentBounds)
        ? gesture.element.closest<HTMLElement>("[data-transcript-id]")?.dataset.transcriptId : null;
      const preserveMovedRow = keepTransitionAnchor || transitionPhase !== "idle" || (readingHistory && !targetId);
      const retained = preserveMovedRow
        ? retainedRowAnchor(beforeIds, ids, previousOffsets.current, offsets, top, top + parentBounds.height)
        : targetId && ids.includes(targetId) ? { id: targetId } : null;
      let row = retained
        ? (rowElements.current.get(retained.id) ?? ref.current.querySelector<HTMLElement>(`[data-transcript-id="${retained.id.replace(/["\\]/g, "\\$&")}"]`))
        : null;
      let anchorId = row && row.isConnected && retained ? retained.id : null;
      if (!anchorId) {
        // Fallback when `before` offsets drifted from DOM geometry: scan the
        // actually mounted visible rows so a prepend never drops its anchor.
        const nextIndices = new Map(ids.map((id, index) => [id, index]));
        const scanStart = Math.max(0, previousRangeStartRef.current);
        const scanEnd = Math.min(beforeIds.length, previousRangeEndRef.current || beforeIds.length);
        for (let prevIndex = scanStart; prevIndex < scanEnd; prevIndex++) {
          const candidateId = beforeIds[prevIndex];
          const nextIndex = nextIndices.get(candidateId);
          if (nextIndex === undefined) {
            // A wheel gesture can release the footer anchor while the only
            // visible row is a clipped summary. Its last card survives as a
            // standalone row even though the summary ID itself disappears.
            if (!candidateId.startsWith("summary_")) continue;
            const track = rowElements.current.get(candidateId)?.querySelector<HTMLElement>("[data-expanding-tail-id]");
            const tailId = track?.dataset.expandingTailId;
            if (!track || !tailId || !nextIndices.has(tailId)) continue;
            // Test the clipped track, not the tail, which may already be below the viewport.
            const rect = track.getBoundingClientRect();
            if (!rect.height || rect.bottom <= parentBounds.top || rect.top >= parentBounds.bottom) continue;
            row = track.querySelector<HTMLElement>(".activity-summary-cards > :last-child");
            if (!row) continue;
            anchorId = tailId;
            break;
          }
          if (preserveMovedRow && Math.abs(offsets[nextIndex] - previousOffsets.current[prevIndex]) < 1) continue;
          const candidateRow = rowElements.current.get(candidateId);
          if (!candidateRow || !candidateRow.isConnected) continue;
          const rect = candidateRow.getBoundingClientRect();
          if (rect.bottom > parentBounds.top && rect.top < parentBounds.bottom) {
            row = candidateRow;
            anchorId = candidateId;
            break;
          }
        }
      }
      if (row && anchorId) {
        anchor = { id: anchorId, visualTop: row.getBoundingClientRect().top };
        if (transitionPhase !== "idle") transitionAnchorRef.current = anchor;
        // Newly inserted rows start with estimated heights; keep the anchor
        // through the measurements that replace them, or the reader is dragged
        // by the difference a frame later.
        stabilizingAnchorRef.current = true;
      }
    }
  }
  if (externalTransitionAnchor) anchor = cardsTransitionReadingAnchor(ref.current) ?? anchor;
  const anchorIndex = anchor ? ids.indexOf(anchor.id) : -1;
  if (anchorIndex < 0) anchor = null;
  if (anchor && !structureChanged && transitionPhase === "idle" && !rowElements.current.get(anchor.id)?.isConnected) {
    anchor = null;
    stabilizingAnchorRef.current = false;
  }
  const anchorTop = anchor && parent
    ? offsets[anchorIndex] - (anchor.visualTop - parent.getBoundingClientRect().top - parent.clientTop) : null;
  const updateViewport = useCallback((force = false) => {
    const element = ref.current, parent = parentRef.current;
    if (!element || !parent) {
      liveTopRef.current = null;
      setViewport(previous => previous.hasScroller ? { ...previous, hasScroller: false } : previous);
      return;
    }
    const parentRect = parent.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const top = Math.round(parentRect.top + parent.clientTop - elementRect.top);
    const height = Math.round(parent.clientHeight || 600);
    liveTopRef.current = top;
    const prev = lastViewportRef.current;
    if (!force && Math.abs(prev.top - top) < 4 && prev.height === height && prev.hasScroller) {
      return;
    }
    setViewport({ top, height, hasScroller: true });
  }, []);
  useConversationFindSource(ref, {
    kind: "list", items, mounted: rowElements.current,
    reveal(index) {
      const parent = parentRef.current, list = ref.current;
      if (!parent || !list) return;
      gestureRowAnchor.current = null;
      readingAnchor.current = null;
      stabilizingAnchorRef.current = false;
      parent.scrollTop += list.getBoundingClientRect().top - parent.getBoundingClientRect().top +
        offsets[index] - parent.clientHeight / 2;
      updateViewport(true);
    },
  });
  const scheduleViewportUpdate = useCallback(() => {
    if (frame.current === null) {
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        rangePrependSyncCountRef.current = 0;
        updateViewport();
      });
    }
  }, [updateViewport]);
  useLayoutEffect(() => {
    const operation = new ScrollOperation();
    mounted.current = true;
    parentRef.current = transcriptScrollParent(ref.current);
    const parent = parentRef.current;
    if (onDeferredReveal) {
      onDeferredReveal();
      // Read the corrected viewport against real tail heights, not estimates.
      if (measuredRevisionRef.current !== committedOffsetsRevisionRef.current) setHeightVersion(value => value + 1);
    }
    updateViewport();
    const cancelRestore = () => {
      if (!restoreRef.current) return;
      restoreRef.current = null;
      onRestoreScrollRef.current?.(null);
    };
    const releaseAnchor = () => {
      transitionAnchorRef.current = null;
      if (stabilizingAnchorRef.current) return;
      readingAnchor.current = null;
      restoredScrollTop.current = null;
    };
    let gestureTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelGestureTimer = () => {
      if (gestureTimer !== null) clearTimeout(gestureTimer);
      gestureTimer = null;
    };
    const clearGestureAnchor = () => {
      cancelGestureTimer();
      gestureRowAnchor.current = null;
      pendingGestureMeasurementRef.current = false;
      releaseAnchor();
    };
    const onFollowLatest = () => {
      // A partially measured prepend and a Planner remount can both outlive
      // the gesture that requested them. Neither owns an explicit follow.
      cancelRestore();
      stabilizingAnchorRef.current = false;
      pendingResizeDeltasRef.current.clear();
      clearGestureAnchor();
    };
    // One virtual row can hold an entire open summary or Code Mode script.
    // Anchor the card's layout box, not its animated contents or the whole group.
    // An expanding command can also move the arguments below it within a card.
    const gestureElement = (target: Element | null) =>
      target?.closest<HTMLElement>(".tool-call-body pre, .card-reveal, [data-transcript-id]");
    const captureGestureAnchor = (element: HTMLElement | null | undefined, awaitingScroll = false) => {
      cancelGestureTimer();
      pendingGestureMeasurementRef.current = false;
      const anchor = parent && element && ref.current?.contains(element)
        ? { element, visualTop: element.getBoundingClientRect().top, scrollTop: parent.scrollTop, awaitingScroll } : null;
      gestureRowAnchor.current = anchor;
      if (anchor?.awaitingScroll) {
        // Do not write scrollTop before the browser has applied a wheel/touch
        // gesture: doing so can cancel the user's actual scroll. A gesture at
        // a boundary may never generate a scroll event, so retry once later.
        gestureTimer = setTimeout(() => {
          gestureTimer = null;
          if (gestureRowAnchor.current !== anchor || !anchor.awaitingScroll) return;
          anchor.awaitingScroll = false;
          if (pendingGestureMeasurementRef.current && mounted.current) setHeightVersion(value => value + 1);
        }, 80);
      }
    };
    const onReadingTarget = (event: Event) => {
      const target = (event as CustomEvent<Element>).detail;
      if (!ref.current?.contains(target)) return;
      cancelRestore();
      releaseAnchor();
      captureGestureAnchor(gestureElement(target));
    };
    const visibleRowsInConversation = () => {
      if (!parent) return [];
      const bounds = getConversationViewport(parent);
      return [...parent.querySelectorAll<HTMLElement>("[data-transcript-id]")].filter(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      });
    };
    const onUserScrollGesture = (e: WheelEvent | TouchEvent) => {
      cancelRestore();
      const target = e.target instanceof Element ? e.target : null;
      let row = gestureElement(target);
      if (!row) {
        const y = e.type === "wheel" ? (e as WheelEvent).clientY : (e as TouchEvent).touches[0]?.clientY;
        const visible = visibleRowsInConversation();
        row = visible.find(candidate => {
          const bounds = candidate.getBoundingClientRect();
          return y !== undefined && y >= bounds.top && y <= bounds.bottom;
        }) ?? visible[0];
      }
      const mayScroll = e.type.startsWith("touch") || Math.abs((e as WheelEvent).deltaY) > 0.5;
      captureGestureAnchor(row, mayScroll);
      if (transitionAnchorRef.current) {
        transitionAnchorRef.current = null;
        stabilizingAnchorRef.current = false;
        readingAnchor.current = null;
        restoredScrollTop.current = null;
        return;
      }
      if (stabilizingAnchorRef.current && parent && restoredScrollTop.current !== null) {
        // If the user scrolled during stabilization, adjust the anchor's expected visualTop
        // by the user's scroll movement so stabilization preserves the user's manual progress.
        const scrollDelta = parent.scrollTop - restoredScrollTop.current;
        if (readingAnchor.current && scrollDelta !== 0) {
          readingAnchor.current.visualTop -= scrollDelta;
          restoredScrollTop.current = parent.scrollTop;
        }
        return;
      }
      releaseAnchor();
    };
    // Anchor once when a touch crosses from a card to the outer viewport.
    const releaseGestures = parent && observeScrollGestures(parent, ({ event, entered }) => {
      if (entered || !gestureRowAnchor.current) onUserScrollGesture(event);
    });
    let scrollbarPointer: number | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (!parent || isNestedScrollGesture(event, parent)) return;
      cancelRestore();
      releaseAnchor();
      if (isScrollbarPointer(parent, event)) {
        // The scrollbar targets the viewport, not its last visible card.
        // Pinning the latter would follow live growth just above it.
        scrollbarPointer = event.pointerId;
        captureGestureAnchor(visibleRowsInConversation()[0]);
      } else {
        gestureRowAnchor.current = null;
      }
    };
    const onPointerUp = (event: PointerEvent) => {
      if (scrollbarPointer !== event.pointerId) return;
      scrollbarPointer = null;
      captureGestureAnchor(visibleRowsInConversation()[0]);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!parent || !transcriptScrollKey(event, parent)) {
        if (parent && isNestedScrollGesture(event, parent)) return;
        // Copy shortcuts and activating a focused control do not move the
        // reader. Keep compensating for any reasoning still growing above.
        if (!parent || !transcriptReadingTarget(parent)) clearGestureAnchor();
        return;
      }
      cancelRestore();
      captureGestureAnchor(gestureElement(target) ?? visibleRowsInConversation()[0], true);
      releaseAnchor();
    };
    const schedule = () => {
      if (syncingViewportScrollRef.current) return;
      rangePrependSyncCountRef.current = 0;
      // Wheel fires before the browser moves scrollTop, so track manual scroll
      // deltas here while a prepend anchor is still stabilizing; otherwise the
      // next measurement commit snaps scrollTop back to the pre-scroll visualTop.
      if (stabilizingAnchorRef.current && readingAnchor.current && parent && restoredScrollTop.current !== null) {
        const userDelta = parent.scrollTop - restoredScrollTop.current;
        if (userDelta !== 0) {
          readingAnchor.current.visualTop -= userDelta;
          restoredScrollTop.current = parent.scrollTop;
        }
      }
      const gesture = gestureRowAnchor.current;
      if (gesture && parent) {
        const position = gesturePosition(gesture, parent);
        if (!position) {
          cancelGestureTimer();
          gestureRowAnchor.current = null;
          pendingGestureMeasurementRef.current = false;
        } else {
          if (gesture.awaitingScroll && Math.abs(parent.scrollTop - gesture.scrollTop) > 0.5) {
            gesture.awaitingScroll = false;
            cancelGestureTimer();
          }
          // Reconcile a pending resize only once native scrolling has landed.
          // Otherwise rebase just the browser's own motion and leave any real
          // layout shift for the measurement commit.
          if (!gesture.awaitingScroll && pendingGestureMeasurementRef.current) {
            pendingGestureMeasurementRef.current = false;
            pendingResizeDeltasRef.current.clear();
            if (Math.abs(position.delta) > 1) {
              parent.scrollTop += Math.round(position.delta);
              if (ref.current) {
                liveTopRef.current = Math.round(parent.getBoundingClientRect().top + parent.clientTop - ref.current.getBoundingClientRect().top);
              }
              dispatchScrollAdjusted(parent);
            }
            gesture.visualTop = gesture.element.getBoundingClientRect().top;
            gesture.scrollTop = parent.scrollTop;
          } else if (!gesture.awaitingScroll && Math.abs(position.delta) <= 1) {
            gesture.visualTop = position.top;
            gesture.scrollTop = parent.scrollTop;
          }
        }
      }
      if (!stabilizingAnchorRef.current && parent && restoredScrollTop.current !== null && Math.abs(parent.scrollTop - restoredScrollTop.current) > 1) releaseAnchor();
      if (transitionPhaseRef.current === "idle") {
        // Window hysteresis: while scrolling comfortably inside the already
        // mounted overscan buffer, skip React re-renders and scrollTop writes
        // completely so native compositor momentum runs with zero micro-jitter.
        // Only flush once the viewport approaches the mounted window edge.
        const element = ref.current;
        if (parent && element) {
          const curTop = Math.round(parent.getBoundingClientRect().top + parent.clientTop - element.getBoundingClientRect().top);
          liveTopRef.current = curTop;
          const curHeight = parent.clientHeight || 600;
          const curOffsets = latestOffsetsRef.current;
          const mountedStart = previousRangeStartRef.current;
          const mountedEnd = previousRangeEndRef.current;
          const safeMargin = Math.max(curHeight * 0.65, 440);
          const withinSafeTop = mountedStart === 0 || curTop >= (curOffsets[mountedStart] ?? 0) + safeMargin;
          const withinSafeBottom = mountedEnd >= latestIdsLengthRef.current || curTop + curHeight <= (curOffsets[mountedEnd] ?? 0) - safeMargin;
          if (!withinSafeTop || !withinSafeBottom) {
            if (frame.current !== null) {
              cancelAnimationFrame(frame.current);
              frame.current = null;
            }
            syncingViewportScrollRef.current = true;
            try {
              flushSync(() => updateViewport(true));
            } catch {
              updateViewport(true);
            } finally {
              syncingViewportScrollRef.current = false;
            }
          }
        } else if (frame.current === null) {
          frame.current = requestAnimationFrame(() => {
            frame.current = null;
            rangePrependSyncCountRef.current = 0;
            updateViewport();
          });
        }
      }
    };
    const onContentGrowth = () => {
      for (const [id, element] of rowElements.current) {
        if (!element.isConnected) continue;
        const rectHeight = element.getBoundingClientRect().height;
        measure(id, rectHeight > 0 ? rectHeight : element.offsetHeight, true, false, true);
      }
    };
    const onExternalScrollAdjusted = () => {
      if (dispatchingScrollAdjustedRef.current || !parent) return;
      if (transitionPhaseRef.current !== "idle" && hasActiveCardsTransitionAnchor()) return;
      if (ref.current) {
        const parentRect = parent.getBoundingClientRect();
        const elementRect = ref.current.getBoundingClientRect();
        liveTopRef.current = Math.round(parentRect.top + parent.clientTop - elementRect.top);
      }
      if (restoredScrollTop.current !== null) {
        restoredScrollTop.current = parent.scrollTop;
      }
      // The caller already compensated `scrollTop` for whatever layout shift
      // just happened (e.g. a column resizing when opening a right pane).
      // Adopt current row heights silently so ResizeObserver does not treat
      // the same shift as a second live resize and double-adjust `scrollTop`.
      pendingResizeDeltasRef.current.clear();
      for (const [id, element] of rowElements.current) {
        if (!element.isConnected) continue;
        const rectHeight = element.getBoundingClientRect().height;
        measure(id, rectHeight > 0 ? rectHeight : element.offsetHeight, false, true, false);
      }
      const reading = readingAnchor.current;
      if (reading) {
        const readingRow = rowElements.current.get(reading.id);
        if (readingRow && readingRow.isConnected) {
          reading.visualTop = readingRow.getBoundingClientRect().top;
        }
      }
      const gesture = gestureRowAnchor.current;
      if (gesture) {
        const row = gesture.element;
        if (row.isConnected) {
          gesture.visualTop = row.getBoundingClientRect().top;
          gesture.scrollTop = parent.scrollTop;
        } else {
          cancelGestureTimer();
          gestureRowAnchor.current = null;
          pendingGestureMeasurementRef.current = false;
        }
      }
    };
    if (parent) operation.observeResize(() => updateViewport(), parent);
    // Measurements and the workbench's initial scroll settle over multiple
    // frames. Never keep ownership after the user starts interacting.
    if (restoreRef.current) operation.timeout(cancelRestore, 300);
    if (parent) {
      parent.addEventListener(FOLLOW_LATEST_EVENT, onFollowLatest);
      parent.addEventListener(LATEST_SCROLL_STEP_EVENT, schedule);
      parent.addEventListener(TRANSCRIPT_READING_TARGET_EVENT, onReadingTarget);
      parent.addEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, onContentGrowth);
      parent.addEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, onExternalScrollAdjusted);
      parent.addEventListener("scroll", schedule, { passive: true });
      parent.addEventListener("pointerdown", onPointerDown, { passive: true });
      parent.addEventListener("keydown", onKeyDown);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
    }
    return () => {
      mounted.current = false;
      parent?.removeEventListener(FOLLOW_LATEST_EVENT, onFollowLatest);
      parent?.removeEventListener(LATEST_SCROLL_STEP_EVENT, schedule);
      parent?.removeEventListener(TRANSCRIPT_READING_TARGET_EVENT, onReadingTarget);
      parent?.removeEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, onContentGrowth);
      parent?.removeEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, onExternalScrollAdjusted);
      parent?.removeEventListener("scroll", schedule);
      releaseGestures?.();
      parent?.removeEventListener("pointerdown", onPointerDown);
      parent?.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      cancelGestureTimer();
      operation.end("dispose");
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      if (deferredHeightRafRef.current !== null) cancelAnimationFrame(deferredHeightRafRef.current);
      deferredHeightRafRef.current = null;
    };
  }, [updateViewport, measure, onDeferredReveal]);
  useEffect(() => {
    const limit = Math.max(400, ids.length * 3);
    if (heights.current.size <= limit && frozenEstimatesRef.current.size <= limit) return;
    const retained = new Set(ids);
    if (heights.current.size > limit) {
      for (const id of heights.current.keys()) if (!retained.has(id)) heights.current.delete(id);
    }
    if (frozenEstimatesRef.current.size > limit) {
      for (const id of frozenEstimatesRef.current.keys()) if (!retained.has(id)) frozenEstimatesRef.current.delete(id);
    }
  }, [ids]);
  const virtual = typeof window !== "undefined" && viewport.hasScroller && items.length > 35;
  const height = parent?.clientHeight || viewport.height;
  const totalHeight = offsets.at(-1) ?? 0;
  const restoreIndex = restoreRef.current ? ids.indexOf(restoreRef.current.id) : -1;
  const restoreTop = restoreIndex >= 0 ? offsets[restoreIndex] - restoreRef.current!.top : null;
  // During an external footer-anchored transition, transcripts above the
  // anchored footer preserve their bottom edge relative to the viewport, while
  // transcripts below it preserve their top edge. Projecting `externalTop` from
  // the anchored edge keeps visible rows mounted on the first handoff render
  // instead of transiently unmounting them while scrollTop catches up.
  const externalTop = externalTransitionAnchor && !pinnedToBottom && parent && ref.current
    ? (() => {
      const parentTop = parent.getBoundingClientRect().top + parent.clientTop;
      const elemRect = ref.current.getBoundingClientRect();
      return structureChanged && isAboveActiveCardsTransitionTrigger(ref.current)
        ? Math.max(0, Math.round(totalHeight - (elemRect.bottom - parentTop)))
        : Math.round(parentTop - elemRect.top);
    })()
    : null;
  const pixelOverscan = Math.max(height * 1.8, 1200);
  const safeMargin = Math.max(height * 0.65, 440);
  const liveTop = liveTopRef.current;
  const prevStart = previousRangeStartRef.current;
  const prevEnd = previousRangeEndRef.current;
  const liveWithinSafeWindow =
    (!structureChanged || isTailAppendOnly) &&
    liveTop !== null &&
    prevEnd > prevStart &&
    prevEnd <= offsets.length - 1 &&
    (prevStart === 0 || liveTop >= (offsets[prevStart] ?? 0) + safeMargin) &&
    (prevEnd >= (isTailAppendOnly ? beforeIds.length : ids.length) || liveTop + height <= (offsets[prevEnd] ?? 0) - safeMargin);
  // Keep the actual mounted range, not just its old viewport coordinate.
  // Recomputing pixel overscan after measuring short rows otherwise mounts a
  // second, third, ... batch and repeatedly rewrites scrollTop in one frame.
  const canReuseWindow = virtual && !pinnedToBottom && !followingLatest &&
    transitionPhase === "idle" && !externalTransitionAnchor && !anchor && !restoreRef.current;
  const effectiveViewportTop = liveTop ?? viewport.top;
  // Deferred history is approached from below. Mount the adjacent tail first
  // so the loader is replaced by real rows rather than the bottom spacer.
  const startAtTail = !parent && !!onDeferredReveal;
  const top = restoreTop ?? anchorTop ?? externalTop ?? (pinnedToBottom || startAtTail ? Math.max(effectiveViewportTop, totalHeight - height) : effectiveViewportTop);
  const range = virtual ? visibleRows(offsets, top, height, overscan, pixelOverscan)
    : { start: 0, end: items.length, paddingTop: 0, paddingBottom: 0 };
  if (canReuseWindow && liveWithinSafeWindow) {
    range.start = prevStart;
    range.paddingTop = offsets[prevStart];
    // Tail output may extend the bottom buffer, but must never bring in
    // unmeasured rows above a reader who just left the bottom.
    range.end = isTailAppendOnly && prevEnd === beforeIds.length ? Math.max(prevEnd, range.end) : prevEnd;
    range.paddingBottom = totalHeight - offsets[range.end];
  } else if (canReuseWindow && !structureChanged && range.start < prevStart && top >= offsets[prevStart]) {
    // Refill in small batches rather than mounting a screen of Markdown in a
    // scroll handler. For faster motion cover the missing margin in one pass,
    // even if the incoming rows are short. Never cap a jump into a spacer.
    const missing = safeMargin - (top - offsets[prevStart]);
    const batch = missing > 0 ? Math.max(SCROLLBACK_BATCH_ROWS, Math.ceil(missing / (COMPACT_ROW_HEIGHT + gap))) : 0;
    range.start = Math.max(range.start, prevStart - batch);
    range.paddingTop = offsets[range.start];
  }
  const tailLimit = externalTransitionAnchor ? getTransitionTailCardLimit() : null;
  // On the first detailed paint, don't replace a clipped group with nearly
  // three screens of new DOM. Count only known card headers; mixed text can
  // be shorter than its estimate. Normal scrollback refills the overscan.
  if (tailLimit !== null && transitionPhase === "idle" && virtual &&
      top + height >= totalHeight && !readingHistory && !restoreRef.current) {
    let remaining = tailLimit;
    for (let i = range.end - 1; i > range.start; i--) {
      if (items[i].type !== "tool_call" && items[i].type !== "thinking") continue;
      if (--remaining === 0) {
        range.start = i;
        range.paddingTop = offsets[i];
        break;
      }
    }
  }
  if (transitionPhase !== "idle" && transitionInitialIdsRef.current === null) {
    const selected = new Set<string>();
    const margin = 120;
    if (parent && ref.current) {
      const parentBounds = parent.getBoundingClientRect();
      const viewTop = parentBounds.top - margin;
      const viewBottom = parentBounds.bottom + margin;
      // Budget from the footer upward *before* mounting children. Once the
      // lower groups fill the viewport, earlier strips can stay summaries
      // until handoff. Without a bottom pin either end can be visible.
      let remaining = tailLimit ?? Infinity;
      if (transitionPhase === "expanding") {
        for (let index = range.end - 1; index >= range.start && remaining > 0; index--) {
          const id = ids[index];
          const el = rowElements.current.get(id);
          if (!el || !el.isConnected) continue;
          const rect = el.getBoundingClientRect();
          if (rect.bottom >= viewTop && rect.top <= viewBottom) {
            selected.add(id);
            remaining -= items[index].summaryItems?.length ?? 0;
          }
        }
      } else {
        const visibleBeforeIds = new Set<string>();
        for (const [id, el] of rowElements.current) {
          if (!el.isConnected) continue;
          const rect = el.getBoundingClientRect();
          if (rect.bottom >= viewTop && rect.top <= viewBottom) {
            visibleBeforeIds.add(id);
          }
        }
        if (visibleBeforeIds.size > 0) {
          for (let index = range.end - 1; index >= range.start && remaining > 0; index--) {
            const item = items[index];
            if (visibleBeforeIds.has(item.id) || item.summaryItems?.some(child => visibleBeforeIds.has(child.id))) {
              selected.add(item.id);
              remaining -= item.summaryItems?.length ?? 0;
            }
          }
        }
      }
      if (selected.size === 0 && rowElements.current.size === 0) {
        const offTop = top - margin;
        const offBottom = top + height + margin;
        for (let index = range.start; index < range.end; index++) {
          const rowStart = offsets[index] ?? 0;
          const rowEnd = offsets[index + 1] ?? rowStart;
          if (rowEnd >= offTop && rowStart <= offBottom) {
            selected.add(ids[index]);
          }
        }
      }
    } else {
      for (let index = range.start; index < range.end; index++) {
        selected.add(ids[index]);
      }
    }
    transitionInitialIdsRef.current = selected;
  } else if (transitionPhase === "expanding" && transitionInitialIdsRef.current !== null && structureChanged) {
    // A brand-new summary group appended while a live expand animation is in
    // flight joins the active transition instead of staying collapsed and
    // popping open at idle handoff.
    const beforeSet = new Set(beforeIds);
    for (let index = range.start; index < range.end; index++) {
      const id = ids[index];
      if (!beforeSet.has(id) && id.startsWith("summary_")) {
        transitionInitialIdsRef.current.add(id);
      }
    }
  }

  // When scrolling upward mounts previously unmeasured older rows above the
  // viewport (especially tall Markdown answers in collapsed-card mode whose
  // real height greatly exceeds the 88px estimate), their DOM height shifts
  // every visible row BEFORE the async measurement re-render runs. Capture a
  // visible retained row's pre-commit screen position here so `useLayoutEffect`
  // compensates `scrollTop` synchronously before the browser paints.
  // Also track lists sitting strictly above the viewport (e.g. an earlier
  // execution turn in a multi-turn conversation) so mounting rows into them
  // never pushes the currently visible conversation below them.
  let rangePrependAnchor: { id: string; visualTop: number } | null = null;
  let aboveViewportBottom: number | null = null;
  if (
    !pinnedToBottom &&
    !followingLatest &&
    !anchor &&
    !restoreRef.current &&
    parent &&
    ref.current
  ) {
    const parentBounds = parent.getBoundingClientRect();
    const elementRect = ref.current.getBoundingClientRect();
    const windowChanged = virtual && (range.start !== previousRangeStartRef.current || range.end !== previousRangeEndRef.current);
    if (elementRect.bottom <= parentBounds.top + 2 && (structureChanged || windowChanged)) {
      const deferredAncestor = ref.current.closest<HTMLElement>("[data-deferred-height-compensated='true']");
      const delegatedAbove = Boolean(deferredAncestor && deferredAncestor.getBoundingClientRect().bottom <= parentBounds.top + 2);
      if (!delegatedAbove) {
        aboveViewportBottom = elementRect.bottom;
      }
    } else if (virtual && range.start < previousRangeStartRef.current) {
      let fallbackAnchor: { id: string; visualTop: number } | null = null;
      for (let index = range.start; index < range.end; index++) {
        const id = ids[index];
        const element = rowElements.current.get(id);
        if (!element || !element.isConnected) continue;
        const rect = element.getBoundingClientRect();
        if (rect.bottom > parentBounds.top && rect.top < parentBounds.bottom) {
          rangePrependAnchor = { id, visualTop: rect.top };
          break;
        }
        if (!fallbackAnchor && rect.top >= parentBounds.top) {
          fallbackAnchor = { id, visualTop: rect.top };
        }
      }
      if (!rangePrependAnchor) rangePrependAnchor = fallbackAnchor;
    }
  }

  const rangeStart = range.start;
  const rangeEnd = range.end;

  useLayoutEffect(() => {
    const before = previousOffsets.current;
    const parent = parentRef.current;
    if (gestureRowAnchor.current && !gestureRowAnchor.current.element.isConnected) {
      gestureRowAnchor.current = null;
      pendingGestureMeasurementRef.current = false;
    }
    const prevRangeStart = previousRangeStartRef.current;
    previousRangeStartRef.current = rangeStart;
    previousRangeEndRef.current = rangeEnd;
    const syncLiveTop = (scroller: HTMLElement) => {
      if (!ref.current) return;
      const parentRect = scroller.getBoundingClientRect();
      const elementRect = ref.current.getBoundingClientRect();
      liveTopRef.current = Math.round(parentRect.top + scroller.clientTop - elementRect.top);
    };
    const rebaseGestureAnchor = (scroller: HTMLElement) => {
      const gesture = gestureRowAnchor.current;
      if (!gesture) return;
      const gestureRow = gesture.element;
      if (gestureRow.isConnected) {
        gesture.visualTop = gestureRow.getBoundingClientRect().top;
        gesture.scrollTop = scroller.scrollTop;
      } else {
        gestureRowAnchor.current = null;
        pendingGestureMeasurementRef.current = false;
      }
    };
    const consumePendingResizeDelta = (limitIndex: number): number => {
      if (pendingResizeDeltasRef.current.size === 0) return 0;
      let total = 0;
      for (const [id, rowDelta] of pendingResizeDeltasRef.current) {
        if (limitIndex === Infinity) {
          total += rowDelta;
          continue;
        }
        const rowIndex = ids.indexOf(id);
        if (rowIndex >= 0 && rowIndex < limitIndex) total += rowDelta;
      }
      pendingResizeDeltasRef.current.clear();
      return total;
    };
    // Child layout effects can measure newly mounted overscan rows before this
    // commit, while `offsets` still contains their estimates. Capture the
    // measurement revision when `offsets` was computed so those later child
    // measurements are associated with the next render that actually includes them,
    // and measurements that already updated `offsets` in an `items` render are
    // compensated right away rather than dropped.
    const hasMeasurementChange = offsetsRevision !== committedOffsetsRevisionRef.current;
    committedOffsetsRevisionRef.current = offsetsRevision;
    const hasMeasuredResize = offsetsResizeRevision !== committedResizedRevisionRef.current;
    committedResizedRevisionRef.current = offsetsResizeRevision;
    // A staged transcript is measured inside a zero-height clipped wrapper
    // behind the live stream; it must not scroll the shared conversation pane.
    if (ref.current?.closest("[data-transcript-staged='true']")) {
      pendingResizeDeltasRef.current.clear();
      previousOffsets.current = offsets;
      previousOffsetIds.current = ids;
      return;
    }
    // Follow state is also updated imperatively from scroll handlers without a
    // React render. Re-read it at commit time so a reader who just scrolled up
    // is never pulled back by this frame's row measurement.
    const positionNow = transcriptPosition(parent);
    const followingLatestNow = positionNow === "latest";
    const bottomPinnedNow = positionNow === "bottom";
    const committedAnchor = followingLatestNow || bottomPinnedNow ? null : anchor;

    const restore = restoreRef.current;
    if (restore && parent && ref.current) {
      const row = [...ref.current.querySelectorAll<HTMLElement>("[data-transcript-id]")]
        .find(item => item.dataset.transcriptId === restore.id);
      if (row) {
        const delta = row.getBoundingClientRect().top - parent.getBoundingClientRect().top - restore.top;
        if (Math.abs(delta) > 0.5) parent.scrollTop += Math.round(delta);
        syncLiveTop(parent);
        rebaseGestureAnchor(parent);
        pendingResizeDeltasRef.current.clear();
        onRestoreScrollRef.current?.(parent.scrollTop);
        dispatchScrollAdjusted(parent);
        previousOffsets.current = offsets;
        previousOffsetIds.current = ids;
        updateViewport();
        return;
      }
      if (!ids.includes(restore.id)) {
        restoreRef.current = null;
        onRestoreScrollRef.current?.(null);
      }
    }

    const hasPendingMeasurements = measuredRevisionRef.current !== committedOffsetsRevisionRef.current;
    // The first render has no samples. Replace its provisional estimates once,
    // while pinned, so e.g. a run of 28px replies doesn't require a 60px
    // scrollTop correction per row when scrolling back through it.
    if (bottomPinnedNow && offsetsRevision === 0 && hasPendingMeasurements) {
      frozenEstimatesRef.current.clear();
    }
    let scheduledSyncCommit = false;
    readingAnchor.current = committedAnchor;
    if (externalTransitionAnchor && parent) {
      pendingResizeDeltasRef.current.clear();
      syncCardsTransitionAnchorScroll();
    } else if (committedAnchor && parent) {
      const retained = committedAnchor;
      const row = rowElements.current.get(retained.id)
        ?? ref.current?.querySelector<HTMLElement>(`[data-transcript-id="${retained.id.replace(/["\\]/g, "\\$&")}"]`);
      let shifted = false;
      pendingResizeDeltasRef.current.clear();
      if (row && row.isConnected) {
        const visualDelta = row.getBoundingClientRect().top - retained.visualTop;
        if (Math.abs(visualDelta) > 0.5) {
          parent.scrollTop += Math.round(visualDelta);
          syncLiveTop(parent);
          rebaseGestureAnchor(parent);
          dispatchScrollAdjusted(parent);
          shifted = true;
        }
      }
      restoredScrollTop.current = parent.scrollTop;
      if (transitionPhase === "idle") {
        transitionAnchorRef.current = null;
        if (!hasPendingMeasurements) {
          stabilizingAnchorRef.current = false;
        }
      }
      if (transitionPhase === "idle" && (shifted || hasPendingMeasurements || before !== offsets || previousOffsetIds.current !== ids)) {
        // Keep `viewport.top` strictly synchronized with the compensated
        // `scrollTop` before paint: leaving `viewport.top` stale until the next
        // rAF would unmount every visible row for one frame if any state update
        // (such as `setLoadingOlder(false)`) renders after the anchor releases.
        updateViewport();
        if (hasPendingMeasurements && rangePrependSyncCountRef.current < 8) {
          rangePrependSyncCountRef.current += 1;
          scheduledSyncCommit = true;
          setHeightVersion(value => value + 1);
        }
      }
    } else {
      if (transitionPhase === "idle") {
        transitionAnchorRef.current = null;
        if (!hasPendingMeasurements) {
          stabilizingAnchorRef.current = false;
        }
      }
      if (bottomPinnedNow && parent) {
        pendingResizeDeltasRef.current.clear();
        if (before !== offsets) {
          // Use the same browser-clamped bottom as the footer transition. The
          // integer client dimensions lose the last fraction of a CSS pixel.
          parent.scrollTop = parent.scrollHeight;
          syncLiveTop(parent);
          rebaseGestureAnchor(parent);
          // A follower's own pin is not the reader scrolling back down. Report it
          // like any other row-height correction so a gesture that just turned
          // following off cannot be undone by a scroll it did not make.
          dispatchScrollAdjusted(parent);
          if (transitionPhase === "idle") scheduleViewportUpdate();
        }
      } else if (!followingLatestNow && parent && ref.current && aboveViewportBottom !== null && parent.scrollTop > 0) {
        const preRenderResizeDelta = consumePendingResizeDelta(Infinity);
        const shift = (ref.current.getBoundingClientRect().bottom - aboveViewportBottom) + preRenderResizeDelta;
        if (Math.abs(shift) > 0.5) {
          parent.scrollTop += Math.round(shift);
          syncLiveTop(parent);
          rebaseGestureAnchor(parent);
          dispatchScrollAdjusted(parent);
          updateViewport();
          if (hasPendingMeasurements && rangePrependSyncCountRef.current < 8) {
            rangePrependSyncCountRef.current += 1;
            scheduledSyncCommit = true;
            setHeightVersion(value => value + 1);
          }
        } else if (hasPendingMeasurements && rangePrependSyncCountRef.current < 8) {
          rangePrependSyncCountRef.current += 1;
          scheduledSyncCommit = true;
          setHeightVersion(value => value + 1);
        }
      } else if (!followingLatestNow && parent && rangePrependAnchor && rangeStart < prevRangeStart) {
        // Compensate newly mounted unmeasured older rows BEFORE the browser
        // paints this frame, preventing a one-frame jump down and snap back.
        const anchoredRow = rowElements.current.get(rangePrependAnchor.id);
        const anchoredIndex = ids.indexOf(rangePrependAnchor.id);
        const preRenderResizeDelta = anchoredIndex >= 0 ? consumePendingResizeDelta(anchoredIndex) : 0;
        if (anchoredRow && anchoredRow.isConnected) {
          const shift = (anchoredRow.getBoundingClientRect().top - rangePrependAnchor.visualTop) + preRenderResizeDelta;
          if (Math.abs(shift) > 0.5) {
            parent.scrollTop += Math.round(shift);
            syncLiveTop(parent);
            rebaseGestureAnchor(parent);
            dispatchScrollAdjusted(parent);
            // Flush both `viewport.top` (from the compensated `scrollTop`) and
            // `offsets` (from child measurements already stored in `heights`)
            // in one synchronous pre-paint commit so `visibleRows` never runs
            // with a stale `viewport.top` and unmounts visible bottom rows.
            if (rangePrependSyncCountRef.current < 8) {
              rangePrependSyncCountRef.current += 1;
              scheduledSyncCommit = true;
              updateViewport();
              if (hasPendingMeasurements) {
                setHeightVersion(value => value + 1);
              }
            } else {
              scheduleViewportUpdate();
            }
          } else if (hasPendingMeasurements && rangePrependSyncCountRef.current < 8) {
            rangePrependSyncCountRef.current += 1;
            scheduledSyncCommit = true;
            setHeightVersion(value => value + 1);
          }
        }
      }
      // Keep the row under the user's gesture steady as rows above it resize.
      // The viewport top may still be in an older row while the user is reading
      // the answer lower down, so anchoring only that top row is insufficient.
      else if (!followingLatestNow && parent && before !== offsets && before.length > 1 &&
          previousOffsetIds.current[0] === ids[0]) {
        const gesture = gestureRowAnchor.current;
        const position = gesture && gesturePosition(gesture, parent);
        if (gesture && !position) {
          gestureRowAnchor.current = null;
          pendingGestureMeasurementRef.current = false;
        }
        if (gesture && position) {
          const row = gesture.element;
          if (gesture.awaitingScroll && Math.abs(parent.scrollTop - gesture.scrollTop) > 0.5) {
            gesture.awaitingScroll = false;
          }
          // An append can also settle a card above the reader. Don't rebase
          // away that shift before ResizeObserver has measured the changed row.
          const contentChanged = isTailAppendOnly || hasMeasurementChange;
          if (!gesture.awaitingScroll) {
            pendingResizeDeltasRef.current.clear();
            if (contentChanged || pendingGestureMeasurementRef.current) {
              // The snapshot is taken before the gesture moves scrollTop. Compare
              // actual geometry rather than cached heights so a measurement already
              // pending at that moment is not compensated twice.
              if (Math.abs(position.delta) > 1) {
                parent.scrollTop += Math.round(position.delta);
                syncLiveTop(parent);
                dispatchScrollAdjusted(parent);
                if (transitionPhase === "idle") updateViewport();
              }
            }
            pendingGestureMeasurementRef.current = false;
            // Rebase either way, so a later unrelated commit cannot apply this
            // gesture's stale measurement to a settled viewport.
            gesture.visualTop = row.getBoundingClientRect().top;
            gesture.scrollTop = parent.scrollTop;
          } else if (contentChanged) {
            pendingGestureMeasurementRef.current = true;
          }
        } else if (hasMeasuredResize && ref.current) {
          const parentTop = parent.getBoundingClientRect().top + parent.clientTop;
          const liveViewportTop = Math.round(parentTop - ref.current.getBoundingClientRect().top);
          if (liveViewportTop > 0) {
            const strictlyAbove = liveViewportTop >= before.at(-1)!;
            const deferredAncestor = strictlyAbove
              ? ref.current.closest<HTMLElement>("[data-deferred-height-compensated='true']")
              : null;
            const delegatedAbove = Boolean(deferredAncestor && deferredAncestor.getBoundingClientRect().bottom <= parentTop + 2);
            if (!delegatedAbove) {
              const index = strictlyAbove ? before.length - 1 : rowAt(before, liveViewportTop);
              // Sum ONLY live post-mount ResizeObserver deltas above the
              // viewport. Using `offsets[index] - before[index]` would include
              // newly mounted rows whose heights were already compensated by
              // `rangePrependAnchor` on Commit #1, double-shifting scrollTop.
              const delta = consumePendingResizeDelta(strictlyAbove ? Infinity : index);
              if (Math.abs(delta) > 0.5 && distanceFromBottom(parent) > CONVERSATION_BOTTOM_THRESHOLD) {
                parent.scrollTop += Math.round(delta);
                syncLiveTop(parent);
                dispatchScrollAdjusted(parent);
                if (transitionPhase === "idle") updateViewport();
              }
            } else {
              pendingResizeDeltasRef.current.clear();
            }
          } else {
            pendingResizeDeltasRef.current.clear();
          }
        }
      }
    }
    // A fast fling can skip the entire mounted window, leaving no retained
    // row to anchor. If shorter-than-estimated replies expose the bottom
    // spacer, refill it before paint without moving the reader's scrollTop.
    if (!scheduledSyncCommit && hasPendingMeasurements && rangeEnd < ids.length &&
        rangePrependSyncCountRef.current < 8 && parent && ref.current && transitionPhase === "idle") {
      const last = rowElements.current.get(ids[rangeEnd - 1]);
      const viewTop = parent.getBoundingClientRect().top + parent.clientTop;
      if (last && last.getBoundingClientRect().bottom < viewTop + parent.clientHeight &&
          ref.current.getBoundingClientRect().bottom > viewTop) {
        rangePrependSyncCountRef.current += 1;
        setHeightVersion(value => value + 1);
      }
    }
    if (!gestureRowAnchor.current?.awaitingScroll) {
      pendingResizeDeltasRef.current.clear();
    }
    if (!scheduledSyncCommit && !hasPendingMeasurements) {
      rangePrependSyncCountRef.current = 0;
    }
    const idsChanged = previousOffsetIds.current !== ids;
    previousOffsets.current = offsets;
    previousOffsetIds.current = ids;
    if (idsChanged && transitionPhase === "idle") {
      let skipTailViewportShift = false;
      if (isTailAppendOnly && !bottomPinnedNow && parent && ref.current) {
        const curTop = Math.round(parent.getBoundingClientRect().top + parent.clientTop - ref.current.getBoundingClientRect().top);
        const curHeight = parent.clientHeight || 600;
        const safeMargin = Math.max(curHeight * 0.65, 440);
        const withinSafeTop = rangeStart === 0 || curTop >= (offsets[rangeStart] ?? 0) + safeMargin;
        const withinSafeBottom = rangeEnd >= ids.length || curTop + curHeight <= (offsets[rangeEnd] ?? 0) - safeMargin;
        skipTailViewportShift = withinSafeTop && withinSafeBottom;
      }
      if (!skipTailViewportShift) scheduleViewportUpdate();
    }
  }, [offsets, offsetsRevision, offsetsResizeRevision, ids, anchor, followingLatest, rangeStart, rangeEnd, transitionPhase, updateViewport, scheduleViewportUpdate, dispatchScrollAdjusted]);
  useEffect(() => {
    if (transitionPhase !== "idle") return;
    for (const [id, element] of rowElements.current) {
      if (!element.isConnected) continue;
      const rectHeight = element.getBoundingClientRect().height;
      measure(id, rectHeight > 0 ? rectHeight : element.offsetHeight);
    }
    scheduleViewportUpdate();
  }, [transitionPhase, measure, scheduleViewportUpdate]);
  return <div ref={ref} data-transcript-list="" data-transcript-at-end={range.end === items.length || undefined}
    style={{ display: "flex", flexDirection: "column", gap, position: "relative",
    minWidth: 0, maxWidth: "100%",
    "--transcript-row-gap": `${gap}px`, "--transcript-pixel-step": `${pixelStep}px`,
    paddingTop: Math.round(range.paddingTop), paddingBottom: Math.round(range.paddingBottom), overflowAnchor: "none" } as React.CSSProperties}>
    {/* These zero-height boundaries survive row virtualization and identify
        tool-only, empty, and not-yet-loaded Planner revisions as well. */}
    {sourceStarts.map(({ source, index }) => <span key={source} aria-hidden="true" data-transcript-source-start={source}
      style={{ position: "absolute", top: offsets[index] ?? totalHeight, height: 0, pointerEvents: "none" }} />)}
    {items.slice(range.start, range.end).map((item, index) => {
      // Notices have no collapsed row to match. Their transition still uses the
      // shared viewport height budget, just like the mounted summary rows.
      const allowTransition = transitionPhase === "idle" || item.type === "notice" || (transitionInitialIdsRef.current?.has(item.id) ?? false);
      // The preceding turn may be outside the mounted window.
      const rowIndex = range.start + index;
      const consecutiveUser = item.role === "user" && items[rowIndex - 1]?.role === "user";
      const fromHistory = prevEnd > 0 && (rowIndex < prevStart || rowIndex >= prevEnd) && beforeIds[rowIndex] === item.id;
      return <MeasuredListRow key={item.id} id={item.id} consecutiveUser={consecutiveUser} fromHistory={fromHistory} measureElement={measureElement} rowElements={rowElements}>
        {renderRow(item, rowIndex, allowTransition)}
      </MeasuredListRow>;
    })}
  </div>;
}
