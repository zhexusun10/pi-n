import {
  FOLLOW_LATEST_EVENT,
  TRANSCRIPT_CONTENT_GROWTH_EVENT,
  TRANSCRIPT_FINAL_OUTPUT_EVENT,
  TRANSCRIPT_READING_TARGET_EVENT,
  TRANSCRIPT_SCROLL_ADJUSTED_EVENT,
  transcriptReadingTarget,
} from "../../services/transcriptScroll";
import { devicePixelSize, quantizeTransitionStep, scrollPixelStep } from "../../services/pixelQuantization";
import {
  CARDS_TRANSITION_DURATION_MS,
  CARDS_TRANSITION_MAX_DURATION_MS,
  LIVE_GROWTH_MIN_DURATION_MS,
  LIVE_GROWTH_MAX_DURATION_MS,
  LIVE_GROWTH_MAX_EXTEND_MS,
  VIEWPORT_BUDGET_MARGIN_PX,
  MIN_TRANSITION_CARD_STRIDE_PX,
  TAIL_ROOM,
  resolveCardsTransitionDuration,
  easeCardsTransition,
  resolveRowCollapseGap,
  syncBodyClip,
  writeRowHeights,
  getRowTotalDelta,
  applyRowAt,
  clippedBodyHeight,
  type CardsTransitionPhase,
  type PendingTransitionRow,
  type ActiveTransitionRow,
  type CardsTransitionAnchor,
} from "./rowGeometry";

export {
  CARDS_TRANSITION_MAX_DURATION_MS,
  type CardsTransitionPhase,
  type PendingTransitionRow,
};

const pendingTransitionRows = new Set<PendingTransitionRow>();
const activeTransitionRows = new Set<ActiveTransitionRow>();
const previousTransitionRows = new WeakMap<HTMLDivElement, ActiveTransitionRow>();
let pendingFlushScheduled = false;
let transitionRafId: number | null = null;
let transitionCompleteRafId: number | null = null;
let transitionStartedAt = 0;
let firstPaintTimestamp = 0;
let transitionDurationMs = CARDS_TRANSITION_DURATION_MS;
let transitionSoftness = 0;
let transitionTailCardLimit: number | null = null;
let awaitingFirstPaint = false;
let lastAppliedEased = 0;
let transitionGeneration = 0;
let transitionOnComplete: (() => void) | null = null;

type CardsTransitionInput = {
  /** Pass null to return to the footer's original position and follow mode. */
  setReadingRow: (row: HTMLElement | null) => boolean;
  onScrollGesture: (direction: number) => void;
};

let activeTransitionAnchor: (CardsTransitionAnchor & CardsTransitionInput) | null = null;

function projectScrollRange(overflow: number) {
  let from = overflow, to = overflow;
  for (const row of activeTransitionRows) {
    if (row.skipHeaderCollapse || row.snapCollapsed) continue;
    if (row.headerTrack) {
      from += row.startHeaderHeight - row.lastHeaderHeight;
      to += (row.collapsing ? row.headerHeight : 0) - row.lastHeaderHeight;
    }
    if (!row.keepBodyOpen) {
      from += row.startBodyHeight - row.lastBodyHeight;
      to += (row.collapsing ? 0 : row.bodyHeight) - row.lastBodyHeight;
    }
    if (row.collapseGap > 0) {
      from += row.startGapOffset - row.lastGapOffset;
      to += (row.collapsing ? 0 : row.collapseGap) - row.lastGapOffset;
    }
  }
  return { from, to };
}

// scrollHeight bottoms out at clientHeight. When only one endpoint fits, a
// hard bottom pin starts/stops scrolling partway through the reveal, making
// replies reverse direction. Reserve enough range to interpolate scrollTop
// on the tracks' own clock without changing either settled layout.
function prepareTransitionTailRoom() {
  const anchor = activeTransitionAnchor;
  if (!anchor) return;
  const { scroller, trigger } = anchor;
  const viewport = scroller.clientHeight;
  const measured = scroller.scrollHeight - viewport;
  if (!anchor.pinToBottom && (measured || !trigger?.dataset.transcriptId)) return;
  let overflow = measured - anchor.carriedRoom;
  if (!measured) {
    // Measure the unclamped content extent without resizing the scroller itself.
    scroller.style.setProperty(TAIL_ROOM, `${viewport}px`);
    overflow = scroller.scrollHeight - 2 * viewport;
  }
  if (!anchor.pinToBottom && trigger) {
    // For a short conversation, reserve the missing scroll range until the
    // cards below the reading row fill it. Otherwise content above pushes
    // the row down and it snaps back when the scroller first overflows.
    let below = overflow;
    for (const row of activeTransitionRows) {
      if (trigger.compareDocumentPosition(row.bodyTrack) & Node.DOCUMENT_POSITION_FOLLOWING) {
        below += getRowTotalDelta(row);
      }
    }
    if (below >= 0) {
      anchor.tailRoom = Math.max(0, -overflow);
      scroller.style.setProperty(TAIL_ROOM, `${anchor.tailRoom}px`);
    } else {
      scroller.style.removeProperty(TAIL_ROOM);
    }
    return;
  }
  const { from, to } = projectScrollRange(overflow);
  if (anchor.carriedRoom || Math.max(from, to) > 0) {
    anchor.tailRoom = Math.max(anchor.carriedRoom, -from, -to);
  }
  if (anchor.tailRoom) {
    const step = scrollPixelStep("fractional");
    anchor.tailRoom = Math.ceil(anchor.tailRoom / step) * step;
    scroller.style.setProperty(TAIL_ROOM, `${anchor.tailRoom}px`);
    if (anchor.trigger) scroller.scrollTop += anchor.trigger.getBoundingClientRect().top - anchor.targetTop;
    anchor.startScroll = scroller.scrollTop;
    anchor.targetScroll = anchor.startScroll;
    const range = projectScrollRange(scroller.scrollHeight - viewport - anchor.tailRoom);
    anchor.startBias = anchor.startScroll - Math.max(0, range.from + anchor.carriedRoom);
  } else {
    anchor.targetScroll = null;
    scroller.style.removeProperty(TAIL_ROOM);
  }
}

function interpolatedScrollTop(anchor: CardsTransitionAnchor, overflow: number, eased: number) {
  const { from, to } = projectScrollRange(overflow - anchor.tailRoom);
  const start = Math.max(0, from + anchor.carriedRoom) + anchor.startBias;
  return start + (Math.max(0, to) - start) * eased;
}

function syncTransitionAnchorScroll(emitEvent = true, scrollBeforeLayout?: number) {
  const anchor = activeTransitionAnchor;
  if (!anchor || !anchor.scroller.isConnected) return;
  const { scroller, trigger, pinToBottom, gesture } = anchor;
  // Only native scrolling should move the footer relative to the animation.
  // Rebase after our own writes so the next frame doesn't count them twice.
  if (gesture) {
    gesture.offset += gesture.scrollTop - (scrollBeforeLayout ?? scroller.scrollTop);
    if (pinToBottom) gesture.offset = Math.max(0, gesture.offset);
  }
  const offset = gesture?.offset ?? 0;
  let target: number;
  if (pinToBottom) {
    if (!anchor.tailRoom || lastAppliedEased === 1) {
      // scrollHeight and clientHeight are integer CSS pixels. Let the browser
      // clamp to its real (possibly fractional) limit on the final paint,
      // before switching to the ordinary virtualized rows.
      if (anchor.tailRoom) {
        anchor.tailRoom = 0;
        anchor.targetScroll = null;
        scroller.style.removeProperty(TAIL_ROOM);
      }
      target = offset ? scroller.scrollHeight - scroller.clientHeight - offset : scroller.scrollHeight;
    } else if (anchor.targetScroll !== null) {
      target = Math.max(0, anchor.targetScroll - offset);
    } else {
      // Fallback before the first tick runs.
      const overflow = scroller.scrollHeight - scroller.clientHeight;
      const step = scrollPixelStep("fractional");
      const delta = interpolatedScrollTop(anchor, overflow, lastAppliedEased) - anchor.startScroll;
      target = Math.max(0, anchor.startScroll + Math.trunc(delta / step) * step - offset);
    }
  } else if (trigger?.isConnected) {
    // Native scrolling snaps to device pixels. Rounding the correction to
    // whole CSS pixels first can overshoot and reverse on the next frame.
    target = scroller.scrollTop + trigger.getBoundingClientRect().top - (anchor.targetTop + offset);
  } else {
    return;
  }
  const previousTop = scroller.scrollTop;
  if (Math.abs(previousTop - target) >= devicePixelSize() / 2) {
    scroller.scrollTop = target;
    if (emitEvent && scroller.scrollTop !== previousTop) scroller.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
  }
  if (gesture) gesture.scrollTop = scroller.scrollTop;
}

function flushPendingTransitionRows(syncAnchor = true) {
  if (pendingTransitionRows.size === 0) return;
  const batch = [...pendingTransitionRows];
  pendingTransitionRows.clear();

  const anchor = activeTransitionAnchor;
  const scroller = anchor?.scroller?.isConnected ? anchor.scroller : null;
  const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
  const viewTop = scroller && scrollerRect ? scrollerRect.top + scroller.clientTop : 0;
  const viewHeight = scroller ? (scroller.clientHeight || 600) : 0;
  const viewBottom = viewTop + viewHeight;
  // Measure the actual content bottom (excluding `--cards-transition-tail-room`
  // and excluding empty viewport space below short conversations) so phantom
  // whitespace never steals animation budget from visible summary rows.
  const scrollStream = scroller?.firstElementChild as HTMLElement | null;
  const scrollPadBottom = scroller ? (parseFloat(getComputedStyle(scroller).paddingBottom) || 0) : 0;
  const scrollContentBottom = scroller
    ? (scrollStream
      ? scrollStream.getBoundingClientRect().bottom + scrollPadBottom
      : viewTop - scroller.scrollTop + scroller.scrollHeight - (anchor?.tailRoom ?? 0))
    : 0;
  const triggerEl = anchor?.trigger?.isConnected ? anchor.trigger : null;
  const triggerTopNow = triggerEl ? triggerEl.getBoundingClientRect().top : viewBottom;
  // Use the pre-mutation anchor screen position (not the live trigger rect,
  // which newly mounted expanded cards can temporarily push below the viewport).
  const anchorScreenY = anchor && scroller
    ? (anchor.pinToBottom
      ? viewBottom
      : (triggerEl
        ? Math.min(viewBottom, Math.max(viewTop, anchor.targetTop))
        : viewBottom))
    : 0;

  // Pass 1 (READ ONLY): measure all intrinsic track heights and positions in a
  // single layout pass instead of alternating read/write/scrollTop per row.
  type MeasuredRow = {
    entry: PendingTransitionRow;
    headerHeight: number;
    fullBodyHeight: number;
    rowTop: number;
    rowBottom: number;
    maxBodyHeight: number;
    bottomAlign: boolean;
    skipHeaderCollapse: boolean;
    snapCollapsed: boolean;
  };
  const measured: MeasuredRow[] = [];
  for (const entry of batch) {
    const headerHeight = entry.headerInner?.getBoundingClientRect().height ?? 0;
    const fullBodyHeight = entry.bodyInner.getBoundingClientRect().height;
    const bodyRect = entry.bodyTrack.getBoundingClientRect();
    measured.push({
      entry,
      headerHeight,
      fullBodyHeight,
      rowTop: entry.headerTrack?.getBoundingClientRect().top ?? bodyRect.top,
      rowBottom: bodyRect.bottom,
      maxBodyHeight: Infinity,
      bottomAlign: false,
      skipHeaderCollapse: false,
      snapCollapsed: false,
    });
  }
  measured.sort((a, b) => a.rowTop - b.rowTop);

  // Allocate a viewport-bounded animation height budget outward from the scroll
  // anchor so expanding/collapsing dozens of cards animates only the portion
  // that can actually enter or leave the viewport, bottom-aligned above a
  // bottom anchor so final visible cards unfurl in place with zero handoff snap.
  if (scroller && anchor && viewHeight > 0) {
    const aboveAnchor: MeasuredRow[] = [];
    const belowAnchor: MeasuredRow[] = [];
    for (const item of measured) {
      const isAbove = anchor.pinToBottom
        || (triggerEl
          ? Boolean(item.entry.bodyTrack.compareDocumentPosition(triggerEl) & Node.DOCUMENT_POSITION_FOLLOWING)
          : item.rowBottom <= anchorScreenY + 2);
      if (isAbove) {
        aboveAnchor.push(item);
      } else {
        belowAnchor.push(item);
      }
    }

    if (aboveAnchor.length > 0) {
      const last = aboveAnchor[aboveAnchor.length - 1];
      const fixedBelowLast = anchor.pinToBottom
        ? Math.max(0, scrollContentBottom - last.rowBottom)
        : Math.max(0, triggerTopNow - last.rowBottom);
      const availableAbove = anchor.pinToBottom ? viewHeight : Math.max(0, anchorScreenY - viewTop);
      let budget = Math.max(0, availableAbove - fixedBelowLast) + VIEWPORT_BUDGET_MARGIN_PX;

      for (let i = aboveAnchor.length - 1; i >= 0; i--) {
        if (i < aboveAnchor.length - 1) {
          const fixedBetween = Math.max(0, aboveAnchor[i + 1].rowTop - aboveAnchor[i].rowBottom);
          budget = Math.max(0, budget - fixedBetween);
        }
        const item = aboveAnchor[i];
        if (item.entry.keepBodyOpen) {
          budget = Math.max(0, budget - item.fullBodyHeight);
        } else if (budget <= 0) {
          item.maxBodyHeight = 0;
          if (!item.entry.collapsing) {
            item.skipHeaderCollapse = true;
          } else {
            item.snapCollapsed = true;
          }
        } else {
          const capped = Math.min(item.fullBodyHeight, Math.ceil(budget));
          if (capped < item.fullBodyHeight) {
            item.maxBodyHeight = capped;
            item.bottomAlign = true;
          }
          budget = Math.max(0, budget - capped);
        }
      }
    }

    if (belowAnchor.length > 0) {
      const first = belowAnchor[0];
      const fixedAboveFirst = Math.max(0, first.rowTop - triggerTopNow);
      let budget = Math.max(0, (viewBottom - anchorScreenY) - fixedAboveFirst) + VIEWPORT_BUDGET_MARGIN_PX;

      for (let i = 0; i < belowAnchor.length; i++) {
        if (i > 0) {
          const fixedBetween = Math.max(0, belowAnchor[i].rowTop - belowAnchor[i - 1].rowBottom);
          budget = Math.max(0, budget - fixedBetween);
        }
        const item = belowAnchor[i];
        if (item.entry.keepBodyOpen) {
          budget = Math.max(0, budget - item.fullBodyHeight);
        } else if (budget <= 0) {
          item.maxBodyHeight = 0;
          if (!item.entry.collapsing) {
            item.skipHeaderCollapse = true;
          } else {
            item.snapCollapsed = true;
          }
        } else {
          const capped = Math.min(item.fullBodyHeight, Math.ceil(budget));
          if (capped < item.fullBodyHeight) {
            item.maxBodyHeight = capped;
          }
          budget = Math.max(0, budget - capped);
        }
      }
    }
  }

  // Pass 2 (WRITE ONLY): apply initial frame heights for every row together.
  const initialEased = lastAppliedEased;
  for (const item of measured) {
    const previous = previousTransitionRows.get(item.entry.bodyTrack);
    if (previous && previous.collapsing !== item.entry.collapsing &&
      !previous.keepBodyOpen && !item.entry.keepBodyOpen && item.entry.bodyTrack.style.height) {
      // Reversals keep the original viewport allocation. Re-budgeting from
      // partially collapsed geometry can classify a still-visible row as
      // offscreen and snap its retained presentation to zero.
      item.maxBodyHeight = previous.maxBodyHeight;
      item.bottomAlign = previous.bottomAlign;
      item.skipHeaderCollapse = previous.maxBodyHeight === 0 && !item.entry.collapsing;
      item.snapCollapsed = previous.maxBodyHeight === 0 && item.entry.collapsing;
    }
    const bodyHeight = item.bottomAlign ? clippedBodyHeight(item.fullBodyHeight, item.maxBodyHeight)
      : Math.min(item.fullBodyHeight, item.maxBodyHeight);
    const { target: gapTargetEl, gap: collapseGap, side: gapSide } = item.entry.collapseGap && !item.entry.headerTrack
      ? resolveRowCollapseGap(item.entry.root)
      : { target: undefined, gap: 0, side: null };
    const existingGapMargin = gapTargetEl && gapSide
      ? parseFloat(gapSide === "top" ? gapTargetEl.style.marginTop : gapTargetEl.style.marginBottom)
      : NaN;
    const startGapOffset = collapseGap > 0
      ? (Number.isFinite(existingGapMargin)
        ? Math.min(collapseGap, Math.max(0, collapseGap + existingGapMargin))
        : (item.entry.collapsing ? collapseGap : 0))
      : 0;
    const active: ActiveTransitionRow = {
      root: gapTargetEl ?? item.entry.root,
      headerTrack: item.entry.headerTrack,
      headerInner: item.entry.headerInner,
      bodyClip: item.entry.bodyClip,
      bodyTrack: item.entry.bodyTrack,
      bodyInner: item.entry.bodyInner,
      headerHeight: item.headerHeight,
      bodyHeight,
      liveTargetBodyHeight: bodyHeight,
      liveTargetStartHeight: bodyHeight,
      liveTargetStartedAt: 0,
      liveTargetDurationMs: 0,
      fullBodyHeight: item.fullBodyHeight,
      maxBodyHeight: item.maxBodyHeight,
      bottomAlign: item.bottomAlign,
      alignToEasedBottom: !item.bottomAlign && !!anchor?.pinToBottom && !!item.entry.headerTrack && !item.entry.keepBodyOpen,
      skipHeaderCollapse: item.skipHeaderCollapse,
      snapCollapsed: item.snapCollapsed,
      collapsing: item.entry.collapsing,
      keepBodyOpen: item.entry.keepBodyOpen,
      collapseGap,
      gapSide,
      lastHeaderHeight: -1,
      lastBodyHeight: -1,
      lastGapOffset: -1,
      // A second click can reverse a global toggle before it settles. The
      // retained tracks still carry the presentation of the previous frame;
      // continue from it instead of snapping to the opposite endpoint.
      startHeaderHeight: parseFloat(item.entry.headerTrack?.style.height ?? "") || 0,
      startBodyHeight: parseFloat(item.entry.bodyTrack.style.height) || 0,
      startGapOffset,
    };
    if (!item.entry.headerTrack?.style.height) active.startHeaderHeight = active.collapsing ? 0 : active.headerHeight;
    if (!item.entry.bodyTrack.style.height) active.startBodyHeight = active.collapsing ? active.bodyHeight : 0;
    if ((active.bottomAlign || active.alignToEasedBottom) && !active.keepBodyOpen) {
      active.bodyTrack.style.display = "flex";
      active.bodyTrack.style.flexDirection = "column";
      active.bodyTrack.style.justifyContent = active.bottomAlign ? "flex-end" : "";
    } else {
      active.bodyTrack.style.display = "";
      active.bodyTrack.style.flexDirection = "";
      active.bodyTrack.style.justifyContent = "";
    }
    if (active.keepBodyOpen) {
      active.startBodyHeight = active.bodyHeight;
      active.lastBodyHeight = active.bodyHeight;
      active.bodyTrack.style.height = "";
      active.bodyTrack.style.visibility = "";
      if (active.bodyClip) {
        active.bodyClip.style.overflow = "";
        active.bodyClip.style.visibility = "";
        active.bodyClip.style.opacity = "";
        active.bodyClip.style.padding = "";
        active.bodyClip.style.margin = "";
      }
    }
    applyRowAt(active, initialEased);
    item.entry.active = active;
    previousTransitionRows.set(active.bodyTrack, active);
    activeTransitionRows.add(active);
  }

  if (transitionStartedAt === 0) {
    let totalAnimatedPx = 0;
    for (const row of activeTransitionRows) {
      if (!row.keepBodyOpen && !row.skipHeaderCollapse && !row.snapCollapsed) {
        totalAnimatedPx += row.collapsing ? row.startBodyHeight : row.bodyHeight;
      }
    }
    transitionDurationMs = resolveCardsTransitionDuration(totalAnimatedPx);
    transitionSoftness = totalAnimatedPx <= 220 ? 0 : Math.min(1, (totalAnimatedPx - 220) / 380);
  }

  if (syncAnchor) {
    syncTransitionAnchorScroll(false);
  }
  if (activeTransitionRows.size > 0 && transitionRafId === null) {
    transitionRafId = requestAnimationFrame(tickCardsTransition);
  }
}

type LiveExpandPreparer = () => Promise<void> | void;
const liveExpandPreparers = new Set<LiveExpandPreparer>();
export const LIVE_EXPAND_PREFETCH_WAIT_MS = 240;

/** Register a live summary-projected transcript that can upgrade to full output
 * before the global "Expand cards" animation starts, preventing streaming CoT
 * cards from expanding as empty shimmer and flashing when full output arrives. */
export function registerLiveExpandPreparer(prepare: LiveExpandPreparer): () => void {
  liveExpandPreparers.add(prepare);
  return () => {
    liveExpandPreparers.delete(prepare);
  };
}

/** Pre-warm any live summary-projected transcripts before starting a global
 * expand transition. Returns `null` synchronously when nothing needs upgrading. */
export function prepareLiveCardsExpand(maxWaitMs = LIVE_EXPAND_PREFETCH_WAIT_MS): Promise<void> | null {
  if (liveExpandPreparers.size === 0) return null;
  const tasks: Array<Promise<unknown>> = [];
  for (const prepare of [...liveExpandPreparers]) {
    try {
      const result = prepare();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        tasks.push(result);
      }
    } catch {
      // Best-effort pre-warm; expand animation still proceeds.
    }
  }
  if (tasks.length === 0) return null;
  return new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    void Promise.allSettled(tasks).then(finish);
  });
}

export function hasActiveCardsTransitionAnchor() {
  return activeTransitionAnchor !== null;
}

export function cardsTransitionFor(scroller: HTMLElement): CardsTransitionInput | null {
  return activeTransitionAnchor?.scroller === scroller ? activeTransitionAnchor : null;
}

// The selected message can sit in the middle of the list. Project the
// virtual window around it instead of around the list's bottom at handoff.
export function cardsTransitionReadingAnchor(list: HTMLElement | null) {
  const anchor = activeTransitionAnchor;
  const row = anchor?.trigger;
  if (!anchor || !row?.dataset.transcriptId || row.parentElement !== list) return null;
  return { id: row.dataset.transcriptId, visualTop: anchor.targetTop };
}

export function isAboveActiveCardsTransitionTrigger(element: HTMLElement): boolean {
  const trigger = activeTransitionAnchor?.trigger;
  if (!activeTransitionAnchor || activeTransitionAnchor.pinToBottom || !trigger?.isConnected) return true;
  return Boolean(element.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function detachCardsTransitionAnchor() {
  if (!activeTransitionAnchor) return;
  activeTransitionAnchor.cleanup();
  activeTransitionAnchor = null;
}

export function cancelCardsTransitionAnchor() {
  if (transitionRafId !== null) {
    cancelAnimationFrame(transitionRafId);
    transitionRafId = null;
  }
  if (transitionCompleteRafId !== null) {
    cancelAnimationFrame(transitionCompleteRafId);
    transitionCompleteRafId = null;
  }
  transitionOnComplete = null;
  transitionGeneration += 1;
  transitionStartedAt = 0;
  firstPaintTimestamp = 0;
  transitionDurationMs = CARDS_TRANSITION_DURATION_MS;
  transitionSoftness = 0;
  transitionTailCardLimit = null;
  awaitingFirstPaint = false;
  lastAppliedEased = 0;
  detachCardsTransitionAnchor();
}

export function syncCardsTransitionAnchorScroll() {
  flushPendingTransitionRows(false);
  syncTransitionAnchorScroll(false);
}

export function finishCardsTransitionAnchor() {
  const anchor = activeTransitionAnchor;
  if (!anchor) return;
  anchor.tailRoom = 0;
  anchor.scroller.style.removeProperty(TAIL_ROOM);
  syncTransitionAnchorScroll(true);
  queueMicrotask(() => {
    if (activeTransitionAnchor !== anchor) return;
    syncTransitionAnchorScroll(true);
  });
  requestAnimationFrame(() => {
    if (activeTransitionAnchor !== anchor) return;
    syncTransitionAnchorScroll(true);
    requestAnimationFrame(() => {
      if (activeTransitionAnchor !== anchor) return;
      syncTransitionAnchorScroll(true);
      cancelCardsTransitionAnchor();
      // The footer press cleared the list's reading position, and our own
      // scroll adjustments changed its baseline. Hand back only a target
      // the reader still owns, so late card resizes keep it in view.
      const target = transcriptReadingTarget(anchor.scroller);
      if (target && anchor.trigger?.contains(target)) {
        anchor.scroller.dispatchEvent(new CustomEvent(TRANSCRIPT_READING_TARGET_EVENT, { detail: target }));
      }
    });
  });
}

export function beginCardsTransitionAnchor(
  scroller: HTMLElement | null,
  footer: HTMLElement | null,
  pinToBottom: boolean,
  onComplete?: () => void,
  onUserInterrupt?: () => void,
  readingRow?: HTMLElement | null,
) {
  const trigger = readingRow ?? footer;
  const previous = activeTransitionAnchor;
  const footerTop = footer?.getBoundingClientRect().top ?? 0;
  const targetTop = readingRow?.getBoundingClientRect().top ?? footerTop;
  const carriedRoom = pinToBottom && scroller && previous?.scroller === scroller && previous.tailRoom
    ? Math.max(0, scroller.scrollTop - (scroller.scrollHeight - scroller.clientHeight - previous.tailRoom)) : 0;
  cancelCardsTransitionAnchor();
  transitionStartedAt = 0;
  firstPaintTimestamp = 0;
  awaitingFirstPaint = true;
  lastAppliedEased = 0;
  transitionOnComplete = onComplete ?? null;
  transitionGeneration += 1;
  // Only a bottom-pinned transition is guaranteed to show the tail of an
  // oversized group. Hold this limit for the whole animation even if a reader
  // gesture releases the scroll anchor partway through it.
  if (pinToBottom && scroller?.clientHeight) {
    transitionTailCardLimit = 1 + Math.ceil((scroller.clientHeight + VIEWPORT_BUDGET_MARGIN_PX) / MIN_TRANSITION_CARD_STRIDE_PX);
  }
  if (scroller) {
    // An interruption releases the anchor, not the card animation.
    if (carriedRoom) scroller.style.setProperty(TAIL_ROOM, `${carriedRoom}px`);
    const interrupt = () => {
      if (activeTransitionAnchor !== anchor) return;
      detachCardsTransitionAnchor();
      onUserInterrupt?.();
    };
    const onPointerDown = ({ target, button }: PointerEvent) => {
      if (target instanceof Element) {
        // A second footer press can reverse the transition. A press on
        // reply text can start a selection that takes over the anchor.
        if (footer?.contains(target)) return;
        if (button === 0 && target.closest(".chat-message-row") &&
            !target.closest("button, [role=button], a, input, textarea")) return;
      }
      interrupt();
    };
    scroller.addEventListener("pointerdown", onPointerDown, { passive: true });
    // Live streaming output (assistant text wraps, new rows, growing cards) can
    // resize the conversation between animation frames while GraphWorkbench's
    // own auto-scroll is suppressed. Compensate synchronously before paint so
    // the anchored footer/trigger never drops for a frame and snaps back.
    const syncLiveScroll = () => {
      if (activeTransitionAnchor !== anchor) return;
      // While `tailRoom > 0` the animation clock interpolates scrollTop on
      // its own schedule, so a second writer would alternate between two
      // scrollHeight snapshots. Once already overflowing (`!tailRoom`), pin
      // synchronously before paint so streaming text below an expanding
      // summary never drops the footer for a frame and snaps cards upward.
      if (!activeTransitionAnchor?.pinToBottom || (!awaitingFirstPaint && !activeTransitionAnchor.tailRoom)) {
        syncTransitionAnchorScroll(true);
      }
    };
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(syncLiveScroll)
      : null;
    if (observer) {
      observer.observe(scroller);
      if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    }
    scroller.addEventListener(FOLLOW_LATEST_EVENT, interrupt);
    scroller.addEventListener(TRANSCRIPT_FINAL_OUTPUT_EVENT, syncLiveScroll);
    scroller.addEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, syncLiveScroll);
    const anchor: CardsTransitionAnchor & CardsTransitionInput = {
      scroller,
      trigger,
      pinToBottom,
      targetTop,
      gesture: null,
      carriedRoom,
      tailRoom: carriedRoom,
      startScroll: scroller.scrollTop,
      startBias: 0,
      targetScroll: null,
      setReadingRow(row) {
        // Tab can scroll between links within one tall message. Rebase
        // even for the same row, or the next frame undoes native navigation.
        if (!row && anchor.trigger === footer) return false;
        anchor.trigger = row ?? footer;
        anchor.targetTop = row?.getBoundingClientRect().top ?? footerTop;
        anchor.pinToBottom = !row && pinToBottom;
        anchor.gesture = null;
        return true;
      },
      onScrollGesture(direction) {
        if (anchor.pinToBottom && direction > 0) return;
        if (anchor.trigger !== footer || !footer?.isConnected) {
          interrupt();
          return;
        }
        // Dropping the footer outright would let the virtualizer pick an
        // unrelated row several groups earlier for even a one-pixel scroll.
        anchor.gesture ??= { scrollTop: scroller.scrollTop, offset: 0 };
      },
      cleanup: () => {
        scroller.style.removeProperty(TAIL_ROOM);
        observer?.disconnect();
        scroller.removeEventListener(FOLLOW_LATEST_EVENT, interrupt);
        scroller.removeEventListener(TRANSCRIPT_FINAL_OUTPUT_EVENT, syncLiveScroll);
        scroller.removeEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, syncLiveScroll);
        scroller.removeEventListener("pointerdown", onPointerDown);
      },
    };
    activeTransitionAnchor = anchor;
  }
  // Always schedule a tick so even transitions with zero visible summary rows
  // complete promptly instead of waiting for a fallback timeout.
  if (transitionRafId === null) {
    transitionRafId = requestAnimationFrame(tickCardsTransition);
  }
}

function tickCardsTransition(now: number) {
  transitionRafId = null;
  flushPendingTransitionRows(false);
  if (activeTransitionRows.size === 0) {
    if (transitionOnComplete) {
      const done = transitionOnComplete;
      transitionOnComplete = null;
      done();
    }
    return;
  }
  if (awaitingFirstPaint) {
    // Frame 0 (eased = 0) was applied in useLayoutEffect and has not painted yet.
    // Let the browser finish Frame 0's style/layout/paint before starting the
    // animation clock so newly mounted cards never skip the start of the curve.
    awaitingFirstPaint = false;
    firstPaintTimestamp = now;
    prepareTransitionTailRoom();
    syncTransitionAnchorScroll(false);
    transitionRafId = requestAnimationFrame(tickCardsTransition);
    return;
  }
  if (transitionStartedAt === 0) {
    // Advance by one real display frame (clamped to [4ms, 16ms]) instead of a
    // hardcoded 16ms jump so 120Hz/144Hz/240Hz displays don't leap 2-4x on
    // frame 1 and then glide more slowly on subsequent frames.
    const frameStep = firstPaintTimestamp > 0
      ? Math.min(16, Math.max(4, now - firstPaintTimestamp))
      : 16;
    transitionStartedAt = now - frameStep;
  }
  const elapsed = Math.max(0, now - transitionStartedAt);
  const progress = Math.min(1, elapsed / transitionDurationMs);
  // Start close to rest, with just enough speed to clear the coarser pixel
  // grids at fractional display scales. Tall groups need no extra push.
  const step = scrollPixelStep("fractional");
  const eased = easeCardsTransition(progress, step / 8 * (1 - transitionSoftness));
  lastAppliedEased = eased;

  // Pass 1 (READ ONLY): refresh live target heights so a streaming thinking
  // card or newly arrived tool call mid-expand never snaps at idle handoff.
  // Ease mid-expand height growth over a short ramp instead of applying
  // `delta * eased` in a single frame (which produces a secondary upward shift
  // of expanding cards during live streaming).
  // Keep collapsing body heights fixed so shrinking cards never bounce larger.
  let anyLiveTargetPending = false;
  const maxLiveEndAt = transitionStartedAt + transitionDurationMs + LIVE_GROWTH_MAX_EXTEND_MS;
  for (const row of activeTransitionRows) {
    if (row.skipHeaderCollapse || row.snapCollapsed) continue;
    if (!row.collapsing && !row.keepBodyOpen) {
      const liveBodyH = row.bodyInner.getBoundingClientRect().height;
      const boundedBodyH = row.bottomAlign ? clippedBodyHeight(liveBodyH, row.maxBodyHeight) : Math.min(liveBodyH, row.maxBodyHeight);
      if (boundedBodyH > 0) {
        row.fullBodyHeight = liveBodyH;
        if (row.liveTargetDurationMs > 0) {
          const lt = Math.min(1, Math.max(0, now - row.liveTargetStartedAt) / row.liveTargetDurationMs);
          if (lt >= 1 || now >= maxLiveEndAt) {
            row.bodyHeight = row.liveTargetBodyHeight;
            row.liveTargetStartHeight = row.liveTargetBodyHeight;
            row.liveTargetStartedAt = 0;
            row.liveTargetDurationMs = 0;
          } else {
            // Growth joins an already moving track rather than starting from rest.
            const le = easeCardsTransition(lt, 0.86);
            const rawH = row.liveTargetStartHeight + (row.liveTargetBodyHeight - row.liveTargetStartHeight) * le;
            const rem = row.liveTargetBodyHeight - rawH;
            row.bodyHeight = Math.max(0, row.liveTargetBodyHeight - Math.round(rem / step) * step);
          }
        }
        if (Math.abs(boundedBodyH - row.liveTargetBodyHeight) >= 0.5) {
          const growthAbs = Math.abs(boundedBodyH - row.bodyHeight);
          const remainingCap = Math.max(0, maxLiveEndAt - now);
          const desiredDuration = Math.min(
            LIVE_GROWTH_MAX_DURATION_MS,
            Math.max(LIVE_GROWTH_MIN_DURATION_MS, Math.round(growthAbs * 2.5)),
          );
          const rampDuration = Math.min(desiredDuration, remainingCap);
          row.liveTargetBodyHeight = boundedBodyH;
          const alreadyReleased = row.bodyTrack.style.height === "" && row.lastBodyHeight >= 0 && (!row.headerTrack || row.lastHeaderHeight <= 0.5);
          if (!alreadyReleased && growthAbs > step && rampDuration > 16 && row.lastBodyHeight >= 0 && progress > 0) {
            row.liveTargetStartHeight = row.bodyHeight;
            row.liveTargetStartedAt = now;
            row.liveTargetDurationMs = rampDuration;
          } else {
            row.bodyHeight = boundedBodyH;
            row.liveTargetStartHeight = boundedBodyH;
            row.liveTargetStartedAt = 0;
            row.liveTargetDurationMs = 0;
          }
        }
        if (row.liveTargetDurationMs > 0) {
          anyLiveTargetPending = true;
        }
      }
    } else if (row.collapsing && row.headerInner) {
      const liveHeaderH = row.headerInner.getBoundingClientRect().height;
      if (liveHeaderH > 0) row.headerHeight = liveHeaderH;
    }
  }

  const rows = [...activeTransitionRows].sort((a, b) =>
    a.bodyTrack.compareDocumentPosition(b.bodyTrack) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const anchor = activeTransitionAnchor;
  // A shrinking track can clamp scrollTop. Sample the reader's movement
  // before writing this frame's heights, not after that clamp.
  const scrollBeforeLayout = anchor?.gesture ? anchor.scroller.scrollTop : undefined;
  if (anchor && !anchor.pinToBottom && anchor.trigger?.isConnected) {
    // Anchor outward from the clicked trigger: rows above keep their bottom
    // edge phase-locked to the trigger, rows below keep their top edge locked.
    const trigger = anchor.trigger;
    let belowAcc = 0;
    let belowTargetAcc = 0;
    for (const row of rows) {
      const isAbove = Boolean(row.bodyTrack.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (isAbove) {
        applyRowAt(row, eased, undefined, true, step);
      } else {
        const d = getRowTotalDelta(row);
        const q = quantizeTransitionStep(d, eased, step, row.collapsing);
        const topShift = belowTargetAcc !== 0 ? { current: belowAcc, target: belowTargetAcc } : undefined;
        applyRowAt(row, eased, q, false, step, topShift);
        belowAcc += q;
        belowTargetAcc += d;
      }
    }
  } else if (anchor?.pinToBottom && anchor.tailRoom > 0 && eased < 1) {
    // Crossing the overflow threshold splits total height travel into a
    // top-scroll portion (above the pivot) and a bottom-shift portion (below
    // the pivot). Quantizing each portion independently keeps scrollTop, every
    // card track, and every reply between rows strictly monotonic without
    // overshoot or reversal.
    const overflow = anchor.scroller.scrollHeight - anchor.scroller.clientHeight;
    const { to } = projectScrollRange(overflow - anchor.tailRoom);
    const endScroll = Math.max(0, to);
    const scrollDeltaTotal = endScroll - anchor.startScroll;
    const deltas = rows.map(getRowTotalDelta);
    const totalG = deltas.reduce((sum, d) => sum + d, 0);
    const dir = Math.sign(totalG);
    const pivotScroll = dir !== 0
      ? dir * Math.min(Math.abs(totalG), Math.max(0, scrollDeltaTotal * dir))
      : 0;
    const extraScroll = scrollDeltaTotal - pivotScroll;
    const extraQ = quantizeTransitionStep(extraScroll, eased, step, rows.every(row => row.collapsing));
    let acc = 0;
    let scrollAccum = 0;
    let bottomAcc = -extraQ;
    let bottomTargetAcc = -extraScroll;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const d = deltas[i];
      if (row.skipHeaderCollapse || row.snapCollapsed) {
        applyRowAt(row, eased, 0, true, step);
        continue;
      }
      if (dir !== 0 && Math.sign(d) === dir) {
        const startAbs = Math.abs(acc);
        const endAbs = Math.abs(acc + d);
        const pivotAbs = Math.abs(pivotScroll);
        if (endAbs <= pivotAbs) {
          const q = quantizeTransitionStep(d, eased, step, row.collapsing);
          applyRowAt(row, eased, q, true, step);
          scrollAccum += q;
        } else if (startAbs >= pivotAbs) {
          const q = quantizeTransitionStep(d, eased, step, row.collapsing);
          const topShift = bottomTargetAcc !== 0 ? { current: bottomAcc, target: bottomTargetAcc } : undefined;
          applyRowAt(row, eased, q, false, step, topShift);
          bottomAcc += q;
          bottomTargetAcc += d;
        } else {
          const wScroll = pivotScroll - acc;
          const wBottom = (acc + d) - pivotScroll;
          const qScroll = quantizeTransitionStep(wScroll, eased, step, row.collapsing);
          const qBottom = quantizeTransitionStep(wBottom, eased, step, row.collapsing);
          // For a top-aligned row straddling the pivot, keep `anchorBottom = false`
          // so `bodyTrack.top` moves by `-qScroll + (nextH - startH)` (same sign),
          // avoiding opposing `+qBottom` vs `-nextB` steps on alternating frames.
          applyRowAt(row, eased, qScroll + qBottom, false, step);
          scrollAccum += qScroll;
          bottomAcc += qBottom;
          bottomTargetAcc += wBottom;
        }
        acc += d;
      } else {
        const q = quantizeTransitionStep(d, eased, step, row.collapsing);
        const isAbove = Math.abs(acc) < Math.abs(pivotScroll);
        const topShift = !isAbove && bottomTargetAcc !== 0 ? { current: bottomAcc, target: bottomTargetAcc } : undefined;
        applyRowAt(row, eased, q, isAbove, step, topShift);
        if (!isAbove) {
          bottomAcc += q;
          bottomTargetAcc += d;
        }
      }
    }
    scrollAccum += extraQ;
    anchor.targetScroll = anchor.startScroll + scrollAccum;
  } else {
    if (anchor) anchor.targetScroll = null;
    const overflows = Boolean(anchor?.pinToBottom && (anchor.scroller.scrollHeight > anchor.scroller.clientHeight || anchor.tailRoom > 0));
    let aboveAcc = 0;
    let aboveTargetAcc = 0;
    for (const row of rows) {
      if (overflows || row.bottomAlign) {
        applyRowAt(row, eased, undefined, true, step);
      } else {
        const d = getRowTotalDelta(row);
        const q = quantizeTransitionStep(d, eased, step, row.collapsing);
        const topShift = aboveTargetAcc !== 0 ? { current: aboveAcc, target: aboveTargetAcc } : undefined;
        applyRowAt(row, eased, q, false, step, topShift);
        aboveAcc += q;
        aboveTargetAcc += d;
      }
    }
  }
  syncTransitionAnchorScroll(false, scrollBeforeLayout);

  if ((progress < 1 || anyLiveTargetPending) && activeTransitionRows.size > 0) {
    transitionRafId = requestAnimationFrame(tickCardsTransition);
  } else if (progress >= 1 && !anyLiveTargetPending && transitionOnComplete) {
    const done = transitionOnComplete;
    const gen = transitionGeneration;
    transitionOnComplete = null;
    // Let the final `eased = 1` frame paint before switching to `"idle"`.
    transitionCompleteRafId = requestAnimationFrame(() => {
      transitionCompleteRafId = null;
      if (transitionGeneration === gen) done();
    });
  }
}

export function registerCardsTransitionRow(entry: PendingTransitionRow): () => void {
  pendingTransitionRows.add(entry);
  if (!pendingFlushScheduled) {
    pendingFlushScheduled = true;
    queueMicrotask(() => {
      pendingFlushScheduled = false;
      flushPendingTransitionRows(true);
    });
  }
  if (transitionRafId === null) {
    transitionRafId = requestAnimationFrame(tickCardsTransition);
  }
  return () => {
    pendingTransitionRows.delete(entry);
    if (entry.active) {
      if (entry.active.alignToEasedBottom) entry.bodyInner.style.marginTop = "";
      activeTransitionRows.delete(entry.active);
      entry.active = null;
    }
    if (activeTransitionRows.size === 0 && pendingTransitionRows.size === 0 && transitionRafId !== null && !transitionOnComplete) {
      cancelAnimationFrame(transitionRafId);
      transitionRafId = null;
    }
  };
}


export function getTransitionTailCardLimit(): number | null {
  return transitionTailCardLimit;
}
