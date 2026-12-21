import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { quantizeTransitionStep, scrollPixelStep } from "../services/pixelQuantization";

/** Dispatched synchronously from `CollapsibleCardBody`'s rAF write so an active
 * card-expansion scroll owner (`useRecordExpansion`) can pin `scrollTop` in the
 * exact same frame before paint, preventing 1-frame downward bounce of the
 * bottom session-details panel (`会话信息`) and footer. */
export const COLLAPSIBLE_BODY_FRAME_EVENT = "pi-n:collapsible-body-frame";

// The scroll owner can hand off to live output as soon as the body is
// unclipped, including instant opens with no animation frames.
function reportExpanded(outer: HTMLElement) {
  outer.dispatchEvent(new CustomEvent(COLLAPSIBLE_BODY_FRAME_EVENT, { bubbles: true, detail: { expanded: true } }));
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function easeCollapsible(t: number, softness: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const cubicOut = easeOutCubic(t);
  if (softness <= 0) return cubicOut;
  const inv = 1 - t;
  const quadOut = 1 - inv * inv;
  const sineInOut = 0.5 * (1 - Math.cos(Math.PI * t));
  const gentle = 0.45 * sineInOut + 0.55 * quadOut;
  return cubicOut + (gentle - cubicOut) * Math.min(1, softness);
}

function getVisibleViewportBottom(element: HTMLElement): number {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = getComputedStyle(parent).overflowY;
    if (/^(auto|scroll|overlay)$/.test(overflowY)) {
      const rect = parent.getBoundingClientRect();
      return Math.min(window.innerHeight, rect.top + parent.clientTop + parent.clientHeight);
    }
  }
  return window.innerHeight;
}

/** Animate intrinsic content with integer-pixel height without ever collapsing
 * the DOM to 0 before an exit animation starts (which would clamp a nested
 * conversation scroller to its final bottom).
 * Lazy children avoid formatting large folded outputs; the last rendered tree
 * is retained only until the closing animation completes.
 *
 * `collapseGap` is the parent flex `gap` in px. A closed body still owns that gap
 * while retained during exit, so a section placed after it jumped by the gap at
 * the very end of the exit. Cancelling the gap alongside the shrinking height
 * keeps both the body and everything below it moving continuously.
 *
 * When `clampToViewport` is enabled (e.g. expanding an `ActivitySummaryRow`
 * holding dozens of cards), off-screen height below the scroll viewport is
 * excluded from the animated height travel so cards unfurl smoothly through the
 * visible area instead of blasting past the viewport in two frames.
 */
export function CollapsibleCardBody({ expanded, children, collapseGap = 0, durationMs = 240, clampToViewport = false }: {
  expanded: boolean;
  children: () => ReactNode;
  collapseGap?: number;
  durationMs?: number;
  clampToViewport?: boolean;
}) {
  const reduceMotion = useReducedMotion();
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const rafIdRef = useRef<number | null>(null);
  const prevExpandedRef = useRef(expanded);
  const lastChildrenRef = useRef<ReactNode>(null);
  const [rendered, setRendered] = useState(expanded);
  const instantCollapse = !expanded && (reduceMotion || durationMs <= 0);

  if (expanded && !rendered) {
    setRendered(true);
  } else if (instantCollapse && rendered) {
    setRendered(false);
  }
  if (expanded) {
    lastChildrenRef.current = children();
  } else if (!rendered || instantCollapse) {
    lastChildrenRef.current = null;
  }

  useEffect(() => () => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (reduceMotion || durationMs <= 0) {
      const opening = expanded && (!prevExpandedRef.current || rafIdRef.current !== null);
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      prevExpandedRef.current = expanded;
      if (outer) {
        outer.style.height = "";
        outer.style.opacity = "";
        outer.style.overflow = "";
        outer.style.contain = "";
        outer.style.marginTop = "";
        if (opening) reportExpanded(outer);
      }
      if (!expanded) setRendered(false);
      return;
    }
    if (expanded === prevExpandedRef.current) return;
    const wasAnimating = rafIdRef.current !== null;
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    prevExpandedRef.current = expanded;

    if (!outer || !inner) {
      if (!expanded) setRendered(false);
      return;
    }

    const step = scrollPixelStep();
    const rawViewportCap = Math.max(160, Math.round(getVisibleViewportBottom(outer) - outer.getBoundingClientRect().top) + 28);
    const viewportCap = clampToViewport
      ? Math.ceil(rawViewportCap / step) * step
      : Infinity;
    const rawStartHeight = expanded
      ? (wasAnimating ? Math.round(outer.offsetHeight || outer.getBoundingClientRect().height) : 0)
      : Math.round(outer.offsetHeight || outer.getBoundingClientRect().height);
    const startHeight = !expanded && clampToViewport
      ? Math.min(rawStartHeight, viewportCap)
      : rawStartHeight;
    const initialFullTargetHeight = expanded
      ? Math.round(inner.offsetHeight || inner.getBoundingClientRect().height)
      : 0;
    const initialAnimatedTarget = expanded && clampToViewport
      ? Math.min(initialFullTargetHeight, viewportCap)
      : initialFullTargetHeight;
    const animatedSpan = Math.abs(initialAnimatedTarget - startHeight);
    const effectiveDurationMs = clampToViewport && animatedSpan > 260
      ? Math.round(durationMs + Math.min(60, ((animatedSpan - 260) / 500) * 60))
      : durationMs;
    const softness = clampToViewport && animatedSpan > 220
      ? Math.min(1, (animatedSpan - 220) / 380)
      : 0;
    const parsedOpacity = parseFloat(outer.style.opacity);
    const startOpacity = expanded
      ? (wasAnimating && Number.isFinite(parsedOpacity) ? parsedOpacity : 0)
      : (wasAnimating && Number.isFinite(parsedOpacity) ? parsedOpacity : 1);
    const parsedMarginTop = parseFloat(outer.style.marginTop);
    const startMarginTop = collapseGap > 0
      ? (wasAnimating && Number.isFinite(parsedMarginTop) ? parsedMarginTop : (expanded ? -collapseGap : 0))
      : 0;
    const targetMarginTop = collapseGap > 0 ? (expanded ? 0 : -collapseGap) : 0;

    if (!expanded && startHeight <= 0) {
      setRendered(false);
      return;
    }

    outer.style.overflow = "hidden";
    // Viewport-clamped summaries reveal whole cards. Layout containment rounds
    // their origin separately at fractional DPI, shifting the icons a pixel
    // when the animation finishes or the footer toggle takes over.
    outer.style.contain = clampToViewport ? "style" : "layout style";
    outer.style.height = `${startHeight}px`;
    outer.style.opacity = `${startOpacity}`;
    if (collapseGap > 0) {
      outer.style.marginTop = `${startMarginTop}px`;
    }

    let animStartHeight = startHeight;
    let lastHeight = startHeight;
    let animStartMarginTop = startMarginTop;
    let lastMarginTop = startMarginTop;
    let animStartOpacity = startOpacity;
    let lastOpacity = startOpacity;
    let lastKnownTargetHeight = initialAnimatedTarget;
    let awaitingFirstPaint = !wasAnimating;
    let originStartTime = 0;
    let startTime = 0;
    let animDurationMs = effectiveDurationMs;
    const maxTotalDurationMs = effectiveDurationMs + 120;

    const tick = (now: number) => {
      rafIdRef.current = null;
      if (awaitingFirstPaint) {
        // Wait for Frame 0 (which mounts and styles newly revealed children)
        // to paint before starting the animation clock so heavy card bodies
        // never skip the beginning of the curve.
        awaitingFirstPaint = false;
        rafIdRef.current = requestAnimationFrame(tick);
        return;
      }
      if (startTime === 0) {
        startTime = now - 16;
        originStartTime = startTime;
      }
      const rawTargetHeight = expanded
        ? Math.round(inner.offsetHeight || inner.getBoundingClientRect().height)
        : 0;
      const targetHeight = expanded && clampToViewport
        ? Math.min(rawTargetHeight, viewportCap)
        : rawTargetHeight;
      // When async card hydration increases the target height mid-expand,
      // smoothly rebase from the current height, margin, and opacity instead of
      // snapping forward or flashing backward. Cap total duration so continuous
      // streaming growth can never keep the reveal open indefinitely.
      const maxRemaining = (originStartTime + maxTotalDurationMs) - now;
      if (expanded && maxRemaining > 32 && Math.abs(targetHeight - lastKnownTargetHeight) >= 2) {
        lastKnownTargetHeight = targetHeight;
        animStartHeight = lastHeight;
        animStartMarginTop = lastMarginTop;
        animStartOpacity = lastOpacity;
        const remaining = Math.max(120, animDurationMs - (now - startTime));
        startTime = now - 16;
        animDurationMs = Math.min(remaining, maxRemaining);
      }
      const progress = Math.min(1, Math.max(0, (now - startTime) / animDurationMs));
      const eased = easeCollapsible(progress, softness);
      const step = scrollPixelStep();
      let nextHeight: number;
      let nextMarginTop = 0;
      if (collapseGap > 0) {
        const totalStart = animStartHeight + animStartMarginTop;
        const totalTarget = targetHeight + targetMarginTop;
        const appliedTotal = totalStart + quantizeTransitionStep(totalTarget - totalStart, eased, step, !expanded);
        nextMarginTop = progress >= 1
          ? targetMarginTop
          : Math.max(-collapseGap, Math.min(0, Math.round(animStartMarginTop + (targetMarginTop - animStartMarginTop) * eased)));
        nextHeight = Math.max(0, Math.round(appliedTotal - nextMarginTop));
        nextMarginTop = Math.round(appliedTotal - nextHeight);
      } else {
        nextHeight = Math.max(0, Math.round(animStartHeight + quantizeTransitionStep(targetHeight - animStartHeight, eased, step, !expanded)));
      }
      const heightChanged = nextHeight !== lastHeight;
      if (heightChanged) {
        outer.style.height = `${nextHeight}px`;
        lastHeight = nextHeight;
      }
      const nextOpacity = expanded
        ? Math.min(1, animStartOpacity + (1 - animStartOpacity) * Math.min(1, eased * 1.25))
        : Math.max(0, animStartOpacity * (1 - eased));
      outer.style.opacity = `${nextOpacity}`;
      lastOpacity = nextOpacity;
      let marginChanged = false;
      if (collapseGap > 0) {
        marginChanged = nextMarginTop !== lastMarginTop;
        if (marginChanged) {
          outer.style.marginTop = `${nextMarginTop}px`;
          lastMarginTop = nextMarginTop;
        }
      }
      if (heightChanged || marginChanged) {
        outer.dispatchEvent(new Event(COLLAPSIBLE_BODY_FRAME_EVENT, { bubbles: true }));
      }

      if (progress < 1) {
        rafIdRef.current = requestAnimationFrame(tick);
        return;
      }

      if (expanded) {
        outer.style.height = "";
        outer.style.opacity = "";
        outer.style.overflow = "";
        outer.style.contain = "";
        outer.style.marginTop = "";
        reportExpanded(outer);
      } else {
        outer.style.height = "0px";
        outer.style.opacity = "0";
        if (collapseGap > 0) outer.style.marginTop = `${-collapseGap}px`;
        outer.dispatchEvent(new Event(COLLAPSIBLE_BODY_FRAME_EVENT, { bubbles: true }));
        setRendered(false);
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [expanded, reduceMotion, collapseGap, durationMs, clampToViewport]);

  if (!rendered) return null;

  return (
    <div ref={outerRef} style={{ width: "100%", minWidth: 0 }}>
      <div ref={innerRef} style={{ width: "100%", minWidth: 0, display: "flow-root" }}>
        {lastChildrenRef.current}
      </div>
    </div>
  );
}
