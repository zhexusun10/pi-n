import { useLayoutEffect, useRef } from "react";
import type { ConversationReader } from "../../../services/conversationReader";
import { scrollPixelStep } from "../../../services/pixelQuantization";
import { ScrollOperation } from "../../../services/scrollLifecycle";
import { COMPOSER_HEIGHT_SYNC_EVENT } from "../../../services/transcriptScroll";

function observeComposer(reader: ConversationReader, view: HTMLElement, scope: ScrollOperation) {
  const composer = view.querySelector<HTMLElement>(".pane-bottom-chat");
  if (!composer) return;
  let wasExpanded = false;
  const update = scope.guard(() => {
    const box = composer.querySelector<HTMLElement>(".prompt-box-container");
    const isResizing = box?.hasAttribute("data-resizing");
    if (box?.classList.contains("expanded")) {
      // Expanded editors overlay the transcript. Keep the last resting inset
      // until collapse finishes instead of pushing the whole page away.
      wasExpanded = true;
      return;
    }
    if (isResizing && wasExpanded) return;
    if (!isResizing) wasExpanded = false;
    const height = Math.round(composer.getBoundingClientRect().height);
    view.style.setProperty("--composer-height", `${height}px`);
    if (!isResizing) view.style.setProperty("--composer-height-resting", `${height}px`);
    if (reader.follows() && !reader.lifecycle.suppressed) {
      reader.pinBottom();
      reader.showButton(false);
    }
  });
  update();
  scope.observeResize(update, composer);
  view.addEventListener(COMPOSER_HEIGHT_SYNC_EVENT, update);
  scope.onEnd(() => view.removeEventListener(COMPOSER_HEIGHT_SYNC_EVENT, update));
}

function observeRows(reader: ConversationReader, el: HTMLElement, scope: ScrollOperation) {
  const syncPixelSize = () => {
    const step = scrollPixelStep("fractional");
    // Whole CSS steps already align the list and its spacers. Rounding the
    // stream again would move the origin of an expanding inline disclosure.
    if (Number.isInteger(step)) el.style.removeProperty("--conversation-pixel");
    else el.style.setProperty("--conversation-pixel", `${step}px`);
  };
  syncPixelSize();
  window.addEventListener("resize", syncPixelSize);
  scope.onEnd(() => window.removeEventListener("resize", syncPixelSize));
  const observer = scope.observeResize(reader.onResize, el);
  const observed = new Set<Element>();
  const sync = scope.guard(() => {
    for (const child of observed) {
      if (child.parentElement !== el) {
        observer.unobserve(child);
        observed.delete(child);
      }
    }
    for (const child of el.children) {
      if (observed.has(child)) continue;
      observer.observe(child);
      observed.add(child);
    }
  });
  sync();
  const children = new MutationObserver(sync);
  children.observe(el, { childList: true });
  scope.onEnd(() => children.disconnect());
}

export function useConversationLayout(reader: ConversationReader, failureNoticeKey: string, hidePlannerResultCards: boolean) {
  const failureNoticeRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = reader.scrollRef.current;
    if (!el) return;
    const scope = new ScrollOperation();
    if (el.parentElement) observeComposer(reader, el.parentElement, scope);
    reader.onScroll();
    observeRows(reader, el, scope);
    return () => scope.end("dispose");
  }, [reader]);

  // A failure notice and reinstated cards are outside the observed stream.
  // Wait for both layout passes but yield to any intervening reader gesture.
  useLayoutEffect(() => {
    if (!failureNoticeKey) return;
    const scope = new ScrollOperation();
    scope.frame(() => scope.frame(() => {
      const el = reader.scrollRef.current, notice = failureNoticeRef.current;
      if (!el || !notice || reader.lifecycle.suppressed || !reader.follows()) return;
      const pane = el.getBoundingClientRect();
      const noticeBox = notice.getBoundingClientRect();
      if (noticeBox.top >= pane.top && noticeBox.bottom <= pane.bottom) return;
      el.scrollTop += Math.round(noticeBox.bottom > pane.bottom
        ? noticeBox.bottom - pane.bottom + 12
        : noticeBox.top - pane.top - 12);
      reader.recordPosition(el);
    }));
    return () => scope.end("dispose");
  }, [failureNoticeKey, hidePlannerResultCards, reader]);
  return failureNoticeRef;
}
