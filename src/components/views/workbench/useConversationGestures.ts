import { useLayoutEffect } from "react";
import type { ConversationReader } from "../../../services/conversationReader";
import { CONVERSATION_BOTTOM_THRESHOLD, distanceFromBottom } from "../../../services/conversationScroll";
import {
  HISTORY_PREPEND_EVENT, TRANSCRIPT_CONTENT_GROWTH_EVENT, TRANSCRIPT_FINAL_OUTPUT_EVENT,
  TRANSCRIPT_READING_TARGET_EVENT, TRANSCRIPT_SCROLL_ADJUSTED_EVENT, isNestedScrollGesture,
  isScrollbarPointer, observeScrollGestures, transcriptReadingTarget, transcriptScrollKey,
} from "../../../services/transcriptScroll";
import { cardsTransitionFor } from "../../activity-summary/transitionCoordinator";
import { getConversationViewport } from "../../AnimatedDisclosure";
import { observeWorkbenchScrollbar } from "../../ui/edgeScrollbar";

// Only persistent messages can anchor a swap between summaries and cards.
// A stale selection or a pointer-focused link behind the composer cannot.
export function visibleReadingRow(scroller: HTMLElement, target = transcriptReadingTarget(scroller)) {
  const row = target?.closest(".chat-message-row")?.closest<HTMLElement>("[data-transcript-id]");
  if (!row || !target) return null;
  const selection = scroller.ownerDocument.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed && scroller.contains(selection.anchorNode)
    ? selection.getRangeAt(0) : null;
  if (!range && !target.matches(":focus-visible")) return null;
  const rect = (range ?? target).getBoundingClientRect();
  const view = getConversationViewport(scroller);
  return rect.bottom > view.top && rect.top < view.bottom ? row : null;
}

/** Translate native intent and virtualizer notices only for this mounted DOM. */
export function useConversationGestures(reader: ConversationReader) {
  useLayoutEffect(() => {
    const el = reader.scrollRef.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    const gesture = (direction: number) => {
      reader.gesture(direction);
      if (direction) cardsTransitionFor(el)?.onScrollGesture(direction);
    };
    const releaseScrollbar = observeWorkbenchScrollbar(el);
    const releaseGestures = observeScrollGestures(el, ({ event, deltaY }) => {
      const moving = event.type === "wheel" ? deltaY < 0 || deltaY > 0.5 : Math.abs(deltaY) > 1;
      gesture(moving ? deltaY : 0);
    });
    el.addEventListener("keydown", event => {
      const direction = transcriptScrollKey(event, el);
      if (direction) gesture(direction);
    }, options);
    el.addEventListener(HISTORY_PREPEND_EVENT, () => reader.prependHistory(), options);
    el.addEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, event => {
      reader.pinBottom();
      if (!(event instanceof CustomEvent && event.detail?.syncOnly)) reader.schedulePin(false);
    }, options);
    el.addEventListener(TRANSCRIPT_FINAL_OUTPUT_EVENT, () => {
      reader.pinBottom(true);
      reader.schedulePin(true);
    }, options);
    el.addEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, () => reader.adjusted(el.scrollTop), options);

    let readingTarget: Element | null = null;
    let pausedFollow = false;
    const syncReadingTarget = () => {
      let target = transcriptReadingTarget(el);
      if (target === readingTarget) return;
      if (target && target === doc.activeElement) {
        // An offscreen focus({ preventScroll: true }) is not navigation.
        const bounds = target.getBoundingClientRect(), viewport = el.getBoundingClientRect();
        if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) target = null;
      }
      if (!target) {
        // A blur before growth resumes follow. Avoid jumping over new text.
        if (pausedFollow && !reader.readingHistory && !reader.dragging && distanceFromBottom(el) <= 2) {
          reader.gestureUp = false;
          reader.setReading(false);
          cardsTransitionFor(el)?.setReadingRow(null);
        }
        readingTarget = null;
        pausedFollow = false;
        return;
      }
      if (!readingTarget) pausedFollow = reader.follows();
      readingTarget = target;
      reader.lastTop = el.scrollTop;
      if (!target.matches(".chat-message-row textarea")) reader.lifecycle.readerIntent();
      reader.holdPosition();
      const transition = cardsTransitionFor(el);
      if (transition) {
        const row = visibleReadingRow(el, target);
        if (row) transition.setReadingRow(row);
      }
      el.dispatchEvent(new CustomEvent(TRANSCRIPT_READING_TARGET_EVENT, { detail: target }));
    };
    let focusFrame: number | undefined;
    el.addEventListener("focusin", event => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === el) return;
      syncReadingTarget();
      if (target.matches(".workspace-details-trigger:focus-visible") && cardsTransitionFor(el)?.setReadingRow(null)) {
        reader.gestureUp = false;
      }
      if (reader.lifecycle.owner === "latest") reader.lifecycle.readerIntent();
      // Focus-induced scrolling can arrive just before or after focusin.
      if (el.scrollTop < reader.lastTop - 1 && distanceFromBottom(el) > CONVERSATION_BOTTOM_THRESHOLD) {
        reader.holdPosition();
      } else if (target.getBoundingClientRect().top < el.getBoundingClientRect().top) {
        reader.focusPending = true;
        if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
        focusFrame = requestAnimationFrame(() => {
          focusFrame = undefined;
          reader.focusPending = false;
        });
      }
    }, options);
    el.addEventListener("focusout", syncReadingTarget, options);
    doc.addEventListener("selectionchange", syncReadingTarget, options);
    el.addEventListener("pointerdown", event => {
      reader.lifecycle.readerIntent(true);
      reader.pointerHeld = true;
      if (!isNestedScrollGesture(event, el) && isScrollbarPointer(el, event)) reader.beginScrollbar(event.pointerId);
    }, options);
    const releasePointer = (event: PointerEvent) => {
      // A double-click can select a word before selectionchange is delivered.
      if (reader.pointerHeld && cardsTransitionFor(el) && doc.getSelection()?.isCollapsed === false) syncReadingTarget();
      reader.pointerHeld = false;
      reader.endScrollbar(event.pointerId);
    };
    window.addEventListener("pointerup", releasePointer, options);
    window.addEventListener("pointercancel", releasePointer, options);
    return () => {
      lifetime.abort();
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
      releaseScrollbar();
      releaseGestures();
    };
  }, [reader]);
}
