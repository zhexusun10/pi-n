import { quantizeTransitionStep, scrollPixelStep } from "../../services/pixelQuantization";

export type CardsTransitionPhase = "idle" | "collapsing" | "expanding";

// Use the same rhythm in both directions, including a single folded card.
export const CARDS_TRANSITION_DURATION_MS = 240;
export const CARDS_TRANSITION_MAX_DURATION_MS = 270;
export const LIVE_GROWTH_MIN_DURATION_MS = 80;
export const LIVE_GROWTH_MAX_DURATION_MS = 180;
export const LIVE_GROWTH_MAX_EXTEND_MS = 160;
// Even a compact notice has an 18px line, 16px padding and a 10px row gap.
// Leave a few pixels of headroom for fractional borders and display scaling.
export const MIN_TRANSITION_CARD_STRIDE_PX = 40;
// Allow a whole folded card past the viewport edge. A single line of
// overscan can leave part of a header to snap in when the reveal ends.
export const VIEWPORT_BUDGET_MARGIN_PX = MIN_TRANSITION_CARD_STRIDE_PX;

export function resolveCardsTransitionDuration(totalAnimatedPx: number): number {
  const ratio = Math.min(1, Math.max(0, (totalAnimatedPx - 460) / 300));
  return Math.round(
    CARDS_TRANSITION_DURATION_MS +
    (CARDS_TRANSITION_MAX_DURATION_MS - CARDS_TRANSITION_DURATION_MS) * ratio,
  );
}

// Cubic Hermite: initial speed is relative to the average; end at rest.
export function easeCardsTransition(t: number, initialSpeed: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t) + initialSpeed * t * (1 - t) ** 2;
}

export type PendingTransitionRow = {
  root?: HTMLDivElement;
  headerTrack?: HTMLDivElement;
  headerInner?: HTMLDivElement;
  bodyClip?: HTMLDivElement;
  bodyTrack: HTMLDivElement;
  bodyInner: HTMLDivElement;
  collapsing: boolean;
  keepBodyOpen: boolean;
  collapseGap?: boolean;
  active: ActiveTransitionRow | null;
};

export type ActiveTransitionRow = {
  root?: HTMLElement;
  headerTrack?: HTMLDivElement;
  headerInner?: HTMLDivElement;
  bodyClip?: HTMLDivElement;
  bodyTrack: HTMLDivElement;
  bodyInner: HTMLDivElement;
  headerHeight: number;
  bodyHeight: number;
  liveTargetBodyHeight: number;
  liveTargetStartHeight: number;
  liveTargetStartedAt: number;
  liveTargetDurationMs: number;
  fullBodyHeight: number;
  maxBodyHeight: number;
  bottomAlign: boolean;
  alignToEasedBottom: boolean;
  skipHeaderCollapse: boolean;
  snapCollapsed: boolean;
  collapsing: boolean;
  keepBodyOpen: boolean;
  collapseGap: number;
  gapSide: "top" | "bottom" | null;
  lastHeaderHeight: number;
  lastBodyHeight: number;
  lastGapOffset: number;
  startHeaderHeight: number;
  startBodyHeight: number;
  startGapOffset: number;
};


export type CardsTransitionAnchor = {
  scroller: HTMLElement;
  trigger: HTMLElement | null;
  pinToBottom: boolean;
  targetTop: number;
  gesture: { scrollTop: number; offset: number } | null;
  carriedRoom: number;
  tailRoom: number;
  startScroll: number;
  startBias: number;
  targetScroll: number | null;
  cleanup: () => void;
};
export const TAIL_ROOM = "--cards-transition-tail-room";
// Headroom for notice shadows and active card glow is applied via
// padding + negative margin on `bodyClip` instead of
// `overflow-clip-margin`, which Safari/WKWebView ignores.
export const SHADOW_CLIP_PAD_PX = 16;
const CARD_EDGE_HIDDEN_PX = 10;
const CARD_EDGE_FADE_PX = 36;

export function noticeGapTarget(root: HTMLElement): HTMLElement {
  return root.parentElement?.hasAttribute("data-transcript-id") ? root.parentElement : root;
}

export function resolveRowCollapseGap(root?: HTMLElement): { target?: HTMLElement; gap: number; side: "top" | "bottom" | null } {
  if (!root) return { gap: 0, side: null };
  const rowEl = noticeGapTarget(root);
  const listEl = rowEl.parentElement;
  if (!listEl) return { gap: 0, side: null };
  const gap = Math.round(parseFloat(getComputedStyle(listEl).rowGap) || 0);
  if (gap <= 0) return { gap: 0, side: null };
  const isFlowSibling = (el: Element | null) => Boolean(el && !el.hasAttribute("data-transcript-source-start"));
  for (let prev = rowEl.previousElementSibling; prev; prev = prev.previousElementSibling) {
    if (isFlowSibling(prev)) return { target: rowEl, gap, side: "top" };
  }
  for (let next = rowEl.nextElementSibling; next; next = next.nextElementSibling) {
    if (isFlowSibling(next)) return { target: rowEl, gap, side: "bottom" };
  }
  return { gap: 0, side: null };
}

export function syncBodyClip(row: ActiveTransitionRow, headerHeight: number, bodyHeight: number) {
  const clip = row.bodyClip;
  if (!clip || row.keepBodyOpen) return;
  if (bodyHeight <= 0) {
    clip.style.overflow = "clip";
    clip.style.visibility = "hidden";
    clip.style.opacity = "";
    clip.style.padding = "";
    clip.style.margin = "";
    return;
  }
  clip.style.visibility = "";
  const bottomClipped = !row.bottomAlign && row.fullBodyHeight > row.bodyHeight + 0.5;
  const bottomFree = !row.bottomAlign && !bottomClipped && bodyHeight >= row.bodyHeight - 0.5;
  const topFree = !row.bottomAlign && (!row.alignToEasedBottom || bottomFree) && (!row.headerTrack || headerHeight <= 0.5);
  if (topFree && bottomFree) {
    // Fully revealed unclipped track: drop clipping entirely so cards, borders,
    // and shadows match the settled idle transcript bit-for-bit across handoff.
    clip.style.overflow = "visible";
    clip.style.opacity = "";
    clip.style.padding = "";
    clip.style.margin = "";
    return;
  }
  clip.style.overflow = "clip";
  // Expand the clip box into the surrounding whitespace only where a card edge
  // is actually present: sides whenever visible, top once the summary header
  // closes, and bottom when the last card's bottom border sits at the clip edge.
  const padTop = topFree ? SHADOW_CLIP_PAD_PX : 0;
  const wantBottomPad = row.bottomAlign || (!bottomClipped && bodyHeight >= row.bodyHeight - 0.5);
  const padBottom = wantBottomPad
    ? Math.min(SHADOW_CLIP_PAD_PX, Math.round(bodyHeight))
    : 0;
  clip.style.padding = `${padTop}px ${SHADOW_CLIP_PAD_PX}px ${padBottom}px`;
  clip.style.margin = `${-padTop}px ${-SHADOW_CLIP_PAD_PX}px ${-padBottom}px`;
  // Dissolve the last header before its border becomes a colored stripe.
  // Keep the remaining layout travel (and the curve on reversal) unchanged.
  if (bodyHeight < CARD_EDGE_FADE_PX) {
    const reveal = (bodyHeight - CARD_EDGE_HIDDEN_PX) / (CARD_EDGE_FADE_PX - CARD_EDGE_HIDDEN_PX);
    clip.style.opacity = easeCardsTransition(reveal, 0).toFixed(3);
  } else if (clip.style.opacity) {
    clip.style.opacity = "";
  }
}

export function writeRowHeights(
  row: ActiveTransitionRow,
  nextHeader: number,
  nextBody: number,
  nextGapOffset = row.collapseGap,
  releaseExpandedHeight = false,
) {
  const safeHeader = Math.max(0, nextHeader);
  const safeBody = Math.max(0, nextBody);
  if (row.headerTrack && safeHeader !== row.lastHeaderHeight) {
    row.headerTrack.style.height = `${safeHeader}px`;
    row.lastHeaderHeight = safeHeader;
  }
  if (!row.keepBodyOpen) {
    const canReleaseHeight = releaseExpandedHeight && !row.collapsing && !row.bottomAlign &&
      row.fullBodyHeight <= row.bodyHeight + 0.5 && safeBody >= row.bodyHeight - 0.5 &&
      (!row.headerTrack || safeHeader <= 0.5);
    if (canReleaseHeight) {
      if (row.bodyTrack.style.height !== "") row.bodyTrack.style.height = "";
      row.lastBodyHeight = safeBody;
    } else if (safeBody !== row.lastBodyHeight) {
      row.bodyTrack.style.height = `${safeBody}px`;
      row.lastBodyHeight = safeBody;
    }
    if (row.alignToEasedBottom) {
      // Match the clipped tail of a tall group. Align to the eased height,
      // not the live DOM height: a new streaming card must not shove the
      // visible stack up an entire row before its growth ramp starts.
      const offset = safeBody - row.bodyHeight;
      row.bodyInner.style.marginTop = offset < 0 ? `${offset}px` : "";
    }
    row.bodyTrack.style.visibility = safeBody > 0 ? "" : "hidden";
    syncBodyClip(row, safeHeader, safeBody);
  }
  if (row.root && row.collapseGap > 0 && row.gapSide) {
    const safeGap = Math.min(row.collapseGap, Math.max(0, nextGapOffset));
    if (safeGap !== row.lastGapOffset) {
      const marginPx = safeGap - row.collapseGap;
      if (row.gapSide === "top") {
        row.root.style.marginTop = marginPx ? `${marginPx}px` : "";
        row.root.style.marginBottom = "";
      } else {
        row.root.style.marginBottom = marginPx ? `${marginPx}px` : "";
        row.root.style.marginTop = "";
      }
      row.lastGapOffset = safeGap;
    }
  }
}

export function getRowTotalDelta(row: ActiveTransitionRow): number {
  if (row.skipHeaderCollapse || row.snapCollapsed) return 0;
  const headerTarget = row.collapsing ? row.headerHeight : 0;
  const bodyStart = row.keepBodyOpen ? row.bodyHeight : row.startBodyHeight;
  const bodyTarget = row.keepBodyOpen ? row.bodyHeight : (row.collapsing ? 0 : row.bodyHeight);
  const gapTarget = row.collapsing ? 0 : row.collapseGap;
  return (headerTarget + bodyTarget + gapTarget) - (row.startHeaderHeight + bodyStart + row.startGapOffset);
}

export function applyRowAt(
  row: ActiveTransitionRow,
  eased: number,
  totalDelta?: number,
  anchorBottom = false,
  step = scrollPixelStep("fractional"),
  topShift?: { current: number; target: number },
) {
  if (row.skipHeaderCollapse || row.snapCollapsed) {
    writeRowHeights(row, row.headerHeight, 0, 0);
    return;
  }

  const headerTarget = row.collapsing ? row.headerHeight : 0;
  const bodyStart = row.keepBodyOpen ? row.bodyHeight : row.startBodyHeight;
  const bodyTarget = row.keepBodyOpen ? row.bodyHeight : (row.collapsing ? 0 : row.bodyHeight);
  const gapTarget = row.collapsing ? 0 : row.collapseGap;
  if (eased <= 0) {
    writeRowHeights(row, row.startHeaderHeight, bodyStart, row.startGapOffset);
    return;
  }
  if (eased >= 1) {
    writeRowHeights(row, headerTarget, bodyTarget, gapTarget, row.liveTargetDurationMs === 0);
    return;
  }

  const rowTotalDelta = (headerTarget + bodyTarget + gapTarget) - (row.startHeaderHeight + bodyStart + row.startGapOffset);
  const appliedDelta = totalDelta ?? quantizeTransitionStep(rowTotalDelta, eased, step, row.collapsing);

  if (!row.headerTrack) {
    const targetTotal = Math.max(0, row.startBodyHeight + row.startGapOffset + appliedDelta);
    if (row.collapseGap > 0) {
      if (!row.collapsing && anchorBottom) {
        const prevB = row.lastBodyHeight >= 0 ? row.lastBodyHeight : row.startBodyHeight;
        const prevG = row.lastGapOffset >= 0 ? row.lastGapOffset : row.startGapOffset;
        const bHi = Math.min(row.bodyHeight, targetTotal - prevG);
        const bLo = Math.min(bHi, Math.max(prevB, targetTotal - row.collapseGap));
        const remExact = Math.max(0, (row.bodyHeight - row.startBodyHeight) * (1 - eased));
        const remSteps = Math.round(remExact / step);
        const kMin = Math.ceil((row.bodyHeight - bHi - 1e-6) / step);
        const kMax = Math.floor((row.bodyHeight - bLo + 1e-6) / step);
        const nextBody = kMin <= kMax
          ? row.bodyHeight - Math.min(kMax, Math.max(kMin, remSteps)) * step
          : Math.min(bHi, Math.max(bLo, Math.round(row.bodyHeight - remExact)));
        writeRowHeights(row, 0, nextBody, targetTotal - nextBody);
      } else {
        const nextGap = Math.min(row.collapseGap, Math.max(0, Math.round(row.startGapOffset + (gapTarget - row.startGapOffset) * eased)));
        const clampedGap = Math.min(nextGap, targetTotal);
        const nextBody = Math.min(row.bodyHeight, Math.max(0, targetTotal - clampedGap));
        writeRowHeights(row, 0, nextBody, targetTotal - nextBody);
      }
    } else {
      writeRowHeights(row, 0, targetTotal, 0);
    }
    return;
  }
  if (row.keepBodyOpen) {
    writeRowHeights(row, row.startHeaderHeight + appliedDelta, row.bodyHeight, row.collapseGap);
    return;
  }
  const canRelease = !row.collapsing && row.liveTargetDurationMs === 0;
  if (row.alignToEasedBottom) {
    // The row's total travel above is already on the device grid. Only the
    // seam between content and summary moves here, not the card's glyphs.
    // A 4px grid at 125% would leave just a handful of steps for one card.
    anchorBottom = true;
    step = 1;
  }

  // Keep headerHeight + bodyHeight === targetTotal while keeping both tracks
  // monotonic, non-negative, and aligned to the card interior's device-pixel
  // phase so icons, borders, and text inside cards never shift mid-transition.
  const prevH = row.lastHeaderHeight >= 0 ? row.lastHeaderHeight : row.startHeaderHeight;
  const prevB = row.lastBodyHeight >= 0 ? row.lastBodyHeight : row.startBodyHeight;
  const targetTotal = Math.max(0, row.startHeaderHeight + row.startBodyHeight + appliedDelta);
  let nextH: number;
  let nextB: number;

  if (!row.collapsing) {
    if (anchorBottom) {
      const bHi = Math.min(bodyTarget, targetTotal - headerTarget);
      const bLo = Math.min(bHi, Math.max(prevB, targetTotal - prevH));
      const remExact = Math.max(0, (bodyTarget - row.startBodyHeight) * (1 - eased));
      const remSteps = Math.round(remExact / step);
      const kMin = Math.ceil((bodyTarget - bHi - 1e-6) / step);
      const kMax = Math.floor((bodyTarget - bLo + 1e-6) / step);
      if (kMin <= kMax) {
        const k = Math.min(kMax, Math.max(kMin, remSteps));
        nextB = bodyTarget - k * step;
      } else {
        nextB = Math.min(bHi, Math.max(bLo, Math.round(bodyTarget - remExact)));
      }
      nextH = targetTotal - nextB;
    } else {
      const hHi = Math.max(headerTarget, Math.min(prevH, targetTotal - prevB));
      const hLo = Math.min(hHi, Math.max(headerTarget, targetTotal - bodyTarget));
      // When earlier rows or scroll shift this row's top downward while its
      // own summary header shrinks upward, pick `nextH` so their sum
      // (`topShift.current + nextH - startHeaderHeight`) moves monotonically
      // along the net card travel instead of zig-zagging on alternating frames.
      const hExact = topShift && !row.bottomAlign
        ? row.startHeaderHeight + quantizeTransitionStep(topShift.target + (headerTarget - row.startHeaderHeight), eased, step, false) - topShift.current
        : row.startHeaderHeight + (headerTarget - row.startHeaderHeight) * eased;
      const hSteps = Math.round((hExact - headerTarget) / step);
      const kMin = Math.ceil((hLo - headerTarget - 1e-6) / step);
      const kMax = Math.floor((hHi - headerTarget + 1e-6) / step);
      if (kMin <= kMax) {
        const k = Math.min(kMax, Math.max(kMin, hSteps));
        nextH = headerTarget + k * step;
      } else {
        nextH = Math.min(hHi, Math.max(hLo, Math.round(hExact)));
      }
      nextB = targetTotal - nextH;
    }
  } else {
    if (anchorBottom) {
      const bHi = Math.max(bodyTarget, Math.min(prevB, targetTotal - prevH));
      const bLo = Math.min(bHi, Math.max(bodyTarget, targetTotal - headerTarget));
      const shrinkExact = Math.max(0, (row.startBodyHeight - bodyTarget) * eased);
      const shrinkSteps = Math.round(shrinkExact / step);
      const kMin = Math.ceil((row.startBodyHeight - bHi - 1e-6) / step);
      const kMax = Math.floor((row.startBodyHeight - bLo + 1e-6) / step);
      if (kMin <= kMax) {
        const k = Math.min(kMax, Math.max(kMin, shrinkSteps));
        nextB = row.startBodyHeight - k * step;
      } else {
        nextB = Math.min(bHi, Math.max(bLo, Math.round(row.startBodyHeight - shrinkExact)));
      }
      nextH = targetTotal - nextB;
    } else {
      const hHi = Math.min(headerTarget, targetTotal - bodyTarget);
      const hLo = Math.min(hHi, Math.max(prevH, targetTotal - prevB));
      const growExact = topShift && !row.bottomAlign
        ? quantizeTransitionStep(topShift.target + (headerTarget - row.startHeaderHeight), eased, step, true) - topShift.current
        : Math.max(0, (headerTarget - row.startHeaderHeight) * eased);
      const growSteps = Math.round(growExact / step);
      const kMin = Math.ceil((hLo - row.startHeaderHeight - 1e-6) / step);
      const kMax = Math.floor((hHi - row.startHeaderHeight + 1e-6) / step);
      if (kMin <= kMax) {
        const k = Math.min(kMax, Math.max(kMin, growSteps));
        nextH = row.startHeaderHeight + k * step;
      } else {
        nextH = Math.min(hHi, Math.max(hLo, Math.round(row.startHeaderHeight + growExact)));
      }
      nextB = targetTotal - nextH;
    }
  }

  writeRowHeights(row, nextH, nextB, row.collapseGap, canRelease);
}

export function clippedBodyHeight(fullHeight: number, limit: number) {
  if (fullHeight <= limit) return fullHeight;
  const step = scrollPixelStep("fractional");
  return Math.max(0, fullHeight - Math.ceil((fullHeight - limit) / step) * step);
}

