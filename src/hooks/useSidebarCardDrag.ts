import React, { useCallback, useEffect, useRef } from "react";
import { useStableCallback } from "./useStableCallback";

const TOUCH_HOLD_MS = 500;
const TOUCH_SLOP_PX = 10;
const DRAG_THRESHOLD_PX = 5;
const AUTO_SCROLL_EDGE_PX = 26;
const AUTO_SCROLL_MAX_STEP_PX = 8;
const DROP_SETTLE_MS = 140;
const DROP_SETTLE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

interface CardSnapshot {
  el: HTMLButtonElement;
  top: number;
  height: number;
  pitch: number;
}

export interface SidebarCardDragBounds {
  minIndex: number;
  maxIndex: number;
}

interface UseSidebarCardDragOptions {
  listRef: React.RefObject<HTMLDivElement | null>;
  viewSelector: string;
  cardSelector: string;
  reduceMotion: boolean;
  onDragStart?: () => void;
  windowed?: { pitch: number; setDragging: (index: number | null) => void } | null;
  onCommit: (fromIndex: number, toIndex: number) => void;
}

export function useSidebarCardDrag({
  listRef,
  viewSelector,
  cardSelector,
  reduceMotion,
  windowed,
  onDragStart,
  onCommit,
}: UseSidebarCardDragOptions) {
  const repaint = useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => { repaint.current?.(); });
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const pendingSettleRef = useRef<{ el: HTMLButtonElement; deltaY: number } | null>(null);
  const settleAnimRef = useRef<Animation | null>(null);

  const stableOnDragStart = useStableCallback(() => onDragStart?.());
  const stableOnCommit = useStableCallback(onCommit);

  const armClickSuppression = useCallback(() => {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 0);
  }, []);

  const onListClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const flushDropSettle = useCallback(() => {
    const pending = pendingSettleRef.current;
    if (!pending) return;
    pendingSettleRef.current = null;
    if (reduceMotion || Math.abs(pending.deltaY) < 1 || !pending.el.isConnected || typeof pending.el.animate !== "function") {
      return;
    }
    settleAnimRef.current?.cancel();
    const anim = pending.el.animate(
      [
        { transform: `translate3d(0, ${pending.deltaY}px, 0)`, zIndex: 10 },
        { transform: "translate3d(0, 0px, 0)", zIndex: 10 },
      ],
      {
        duration: DROP_SETTLE_MS,
        easing: DROP_SETTLE_EASING,
      },
    );
    settleAnimRef.current = anim;
    anim.onfinish = () => {
      if (settleAnimRef.current === anim) settleAnimRef.current = null;
    };
    anim.oncancel = () => {
      if (settleAnimRef.current === anim) settleAnimRef.current = null;
    };
  }, [reduceMotion]);

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    settleAnimRef.current?.cancel();
    settleAnimRef.current = null;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  }, []);

  const startPress = useCallback((
    event: React.PointerEvent<HTMLButtonElement>,
    originIndex: number,
    dragBounds: SidebarCardDragBounds | null,
  ) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const touch = event.pointerType === "touch";
    const canDrag = dragBounds && dragBounds.minIndex < dragBounds.maxIndex;
    if (!canDrag && !touch) return;
    const bounds = dragBounds ?? { minIndex: originIndex, maxIndex: originIndex };
    const list = listRef.current;
    if (!list) return;

    cleanupRef.current?.();
    cleanupRef.current = null;

    const pointerId = event.pointerId;
    let held = false;
    const originCard = event.currentTarget;
    const pressClientX = event.clientX;
    const pressClientY = event.clientY;
    let startClientY = pressClientY;
    let startScrollTop = list.scrollTop;
    let lastClientY = pressClientY;
    let holdTimer: number | undefined;
    let active = false;
    let cards: CardSnapshot[] = [];
    let targetIndex = originIndex;
    let lastClampedDeltaY = 0;
    let autoScrollRaf = 0;
    let prevBodyCursor = "";

    // A windowed section has a uniform pitch. Work in logical indices even
    // while auto-scroll replaces the mounted neighbors under the pointer.
    const geometry = (index: number) => windowed
      ? { top: index * windowed.pitch, height: windowed.pitch, pitch: windowed.pitch }
      : cards[index];
    const eachMounted = (visit: (el: HTMLButtonElement, index: number) => void) => {
      if (windowed) {
        list.querySelectorAll<HTMLButtonElement>(cardSelector).forEach(el => visit(el, Number(el.dataset.runIndex)));
      } else cards.forEach(({ el }, i) => visit(el, i));
    };
    const applyPositions = () => {
      const dragged = geometry(originIndex);
      const rawDeltaY = (lastClientY - startClientY) + (list.scrollTop - startScrollTop);
      const minCard = geometry(bounds.minIndex);
      const maxCard = geometry(bounds.maxIndex);
      const minDeltaY = minCard.top - dragged.top;
      const maxDeltaY = (maxCard.top + maxCard.height - dragged.height) - dragged.top;
      const clampedDeltaY = Math.max(minDeltaY, Math.min(maxDeltaY, rawDeltaY));
      lastClampedDeltaY = clampedDeltaY;

      const dragTop = dragged.top + clampedDeltaY;
      const dragBottom = dragTop + dragged.height;
      let nextTarget = originIndex;
      if (windowed) {
        nextTarget += Math.round(clampedDeltaY / windowed.pitch);
      } else if (clampedDeltaY > 0) {
        for (let i = originIndex + 1; i <= bounds.maxIndex; i++) {
          if (dragBottom > cards[i].top + cards[i].height / 2) nextTarget = i;
          else break;
        }
      } else if (clampedDeltaY < 0) {
        for (let i = originIndex - 1; i >= bounds.minIndex; i--) {
          if (dragTop < cards[i].top + cards[i].height / 2) nextTarget = i;
          else break;
        }
      }
      targetIndex = nextTarget;

      originCard.style.transform = `translate3d(0, ${clampedDeltaY}px, 0)`;
      eachMounted((el, i) => {
        if (i === originIndex) return;
        let shift = 0;
        if (targetIndex > originIndex && i > originIndex && i <= targetIndex) {
          shift = -dragged.pitch;
        } else if (targetIndex < originIndex && i >= targetIndex && i < originIndex) {
          shift = dragged.pitch;
        }
        el.style.transform = shift === 0 ? "" : `translate3d(0, ${shift}px, 0)`;
      });
    };

    const stepAutoScroll = () => {
      autoScrollRaf = 0;
      if (!active) return;
      const rect = list.getBoundingClientRect();
      let scrollDelta = 0;
      if (lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && list.scrollTop > 0) {
        const ratio = Math.min(1, (rect.top + AUTO_SCROLL_EDGE_PX - lastClientY) / AUTO_SCROLL_EDGE_PX);
        scrollDelta = -Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
      } else if (
        lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX &&
        list.scrollTop + list.clientHeight < list.scrollHeight
      ) {
        const ratio = Math.min(1, (lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
        scrollDelta = Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
      }
      if (scrollDelta !== 0) {
        const prev = list.scrollTop;
        list.scrollTop = prev + scrollDelta;
        if (list.scrollTop !== prev) {
          applyPositions();
          autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        }
      }
    };

    const ensureAutoScroll = () => {
      if (!active || autoScrollRaf !== 0) return;
      if (list.scrollHeight <= list.clientHeight) return;
      const rect = list.getBoundingClientRect();
      if (
        (lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && list.scrollTop > 0) ||
        (lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX && list.scrollTop + list.clientHeight < list.scrollHeight)
      ) {
        autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
    };

    const activate = () => {
      if (listRef.current !== list || !list.contains(originCard) || originCard.disabled || originCard.closest("[inert]")) return false;
      const view = originCard.closest<HTMLElement>(viewSelector) ?? list;
      const elements = Array.from(view.querySelectorAll<HTMLButtonElement>(cardSelector));
      if (windowed) {
        if (Number(originCard.dataset.runIndex) !== originIndex) return false;
      } else if (elements[originIndex] !== originCard || bounds.maxIndex >= elements.length || bounds.minIndex < 0) return false;

      settleAnimRef.current?.cancel();
      settleAnimRef.current = null;
      for (const el of elements) {
        if (typeof el.getAnimations === "function") {
          for (const anim of el.getAnimations()) anim.cancel();
        }
      }

      const rawSnapshots = windowed ? [] : elements.map((el) => ({
        el,
        top: el.offsetParent === view ? el.offsetTop : el.offsetTop - view.offsetTop,
        height: el.offsetHeight,
      }));
      cards = rawSnapshots.map((item, idx) => {
        let pitch = item.height;
        // Headers separate groups. Only neighboring cards inside this drag's
        // bounds contribute to the distance displaced by the source card.
        if (idx < bounds.maxIndex) {
          pitch = rawSnapshots[idx + 1].top - item.top;
        } else if (idx > bounds.minIndex) {
          const gap = item.top - (rawSnapshots[idx - 1].top + rawSnapshots[idx - 1].height);
          pitch = item.height + Math.max(0, gap);
        }
        return { ...item, pitch };
      });

      startScrollTop = list.scrollTop;
      active = true;
      prevBodyCursor = document.body.style.cursor;
      document.body.style.cursor = "grabbing";
      list.classList.add("is-dragging");
      list.dataset.dragging = "true";
      originCard.classList.add("is-drag-source");
      if (windowed) {
        windowed.setDragging(originIndex);
        repaint.current = applyPositions;
      }
      stableOnDragStart();
      return true;
    };

    const finish = (commit: boolean) => {
      window.clearTimeout(holdTimer);
      if (autoScrollRaf !== 0) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = 0;
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", cancelCleanup);
      window.removeEventListener("contextmenu", onContextMenu, true);
      window.removeEventListener("pointerdown", cancelCleanup, true);
      list.removeEventListener("scroll", cancelPendingHold);
      window.removeEventListener("keydown", onKeyDown, true);
      if (cleanupRef.current === cancelCleanup) cleanupRef.current = null;

      if (held || active) armClickSuppression();
      if (!active) return;
      active = false;
      document.body.style.cursor = prevBodyCursor;
      // Snap the drag-bleed padding/margin/max-height back immediately so
      // `.projects-list`'s collapse transitions never animate on drop.
      const prevListTransition = list.style.transition;
      list.style.transition = "none";
      list.classList.remove("is-dragging");
      delete list.dataset.dragging;
      void list.offsetHeight;
      list.style.transition = prevListTransition;

      repaint.current = null;
      windowed?.setDragging(null);
      const dragged = geometry(originIndex);
      eachMounted(el => { el.style.transform = ""; });
      originCard.classList.remove("is-drag-source");

      if (commit && targetIndex !== originIndex) {
        const targetCard = geometry(targetIndex);
        const targetTop = targetIndex < originIndex
          ? targetCard.top
          : targetCard.top + targetCard.height - dragged.height;
        const settleDeltaY = (dragged.top + lastClampedDeltaY) - targetTop;
        pendingSettleRef.current = { el: originCard, deltaY: settleDeltaY };
        stableOnCommit(originIndex, targetIndex);
      } else if (!reduceMotion && Math.abs(lastClampedDeltaY) > 1 && typeof originCard.animate === "function") {
        settleAnimRef.current?.cancel();
        const anim = originCard.animate(
          [
            { transform: `translate3d(0, ${lastClampedDeltaY}px, 0)`, zIndex: 10 },
            { transform: "translate3d(0, 0px, 0)", zIndex: 10 },
          ],
          { duration: DROP_SETTLE_MS, easing: DROP_SETTLE_EASING },
        );
        settleAnimRef.current = anim;
        anim.onfinish = () => {
          if (settleAnimRef.current === anim) settleAnimRef.current = null;
        };
        anim.oncancel = () => {
          if (settleAnimRef.current === anim) settleAnimRef.current = null;
        };
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      lastClientY = moveEvent.clientY;
      if (!active) {
        const dx = Math.abs(moveEvent.clientX - pressClientX);
        const dy = Math.abs(lastClientY - pressClientY);
        if (touch) {
          if (Math.hypot(dx, dy) <= TOUCH_SLOP_PX) return;
          if (!held || !canDrag) return finish(false);
        }
        if (dy < DRAG_THRESHOLD_PX || dy < dx) return;
        if (!activate()) {
          finish(false);
          return;
        }
      }
      moveEvent.preventDefault();
      applyPositions();
      ensureAutoScroll();
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      if (active) {
        lastClientY = upEvent.clientY;
        applyPositions();
      }
      finish(true);
    };

    const onPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return;
      finish(false);
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      if (active) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
      }
      finish(false);
    };

    const cancelCleanup = () => finish(false);
    const cancelPendingHold = () => { if (!active) finish(false); };
    // Touchend follows pointerup. Cancel its compatibility mouse events so
    // release cannot refocus the card or click a menu item under the finger.
    const endHold = (event: TouchEvent) => {
      originCard.removeEventListener("touchend", endHold);
      originCard.removeEventListener("touchcancel", endHold);
      if (event.type === "touchend" && event.cancelable) event.preventDefault();
    };
    const onContextMenu = (menu: MouseEvent) => {
      if (!touch || !(menu.target instanceof Node) || !originCard.contains(menu.target)) return finish(false);
      // Whichever fires first owns this hold. A later native event must
      // not reach the open menu's window listener or re-anchor the menu.
      if (held) {
        menu.preventDefault();
        menu.stopImmediatePropagation();
        return;
      }
      window.clearTimeout(holdTimer);
      held = true;
      startClientY = lastClientY;
      originCard.addEventListener("touchend", endHold, { passive: false });
      originCard.addEventListener("touchcancel", endHold);
    };
    cleanupRef.current = cancelCleanup;

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", cancelCleanup);
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("keydown", onKeyDown, true);
    if (touch) {
      window.addEventListener("pointerdown", cancelCleanup, true);
      list.addEventListener("scroll", cancelPendingHold);
      // iOS does not emit contextmenu for ordinary buttons. Use the same
      // event path as right-click so the current card owns the menu.
      holdTimer = window.setTimeout(() => {
        if (!list.contains(originCard) || originCard.disabled || originCard.closest("[inert]")) return finish(false);
        originCard.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: pressClientX, clientY: pressClientY,
        }));
      }, TOUCH_HOLD_MS);
    }
  }, [armClickSuppression, cardSelector, listRef, reduceMotion, stableOnCommit, stableOnDragStart, viewSelector, windowed]);

  return {
    startPress,
    cancelDrag: () => cleanupRef.current?.(),
    onListClickCapture,
    flushDropSettle,
  };
}
