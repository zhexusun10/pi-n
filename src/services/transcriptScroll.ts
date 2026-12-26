import { CONVERSATION_BOTTOM_THRESHOLD, distanceFromBottom } from "./conversationScroll";

export const HISTORY_PREPEND_EVENT = "pi-n:history-prepend";
export const FOLLOW_LATEST_EVENT = "pi-n:follow-latest";
/** A selection or a focused control can identify the row being read even
 * when the user hasn't scrolled. The virtualizer anchors that row on resize. */
export const TRANSCRIPT_READING_TARGET_EVENT = "pi-n:transcript-reading-target";

export function transcriptReadingTarget(container: HTMLElement): Element | null {
  const doc = container.ownerDocument;
  const selection = doc.getSelection();
  const node = selection?.anchorNode;
  if (node && !selection.isCollapsed && container.contains(node)) {
    return node instanceof Element ? node : node.parentElement;
  }
  // A caret or selection in the separate composer must not pause the answer.
  const active = doc.activeElement;
  if (!active || active === container || !container.contains(active)) return null;
  return active.matches(".markdown-content *, .chat-message-row textarea, [data-transcript-id] :focus-visible")
    ? active : null;
}

/** A virtualized row-height correction moved the outer viewport; it is not a
 * reader scrolling back down to the latest output. */
export const TRANSCRIPT_SCROLL_ADJUSTED_EVENT = "pi-n:transcript-scroll-adjusted";
/** The overlaid composer snapped to a settled height (e.g. on submit); update
 * the conversation scroller's bottom padding synchronously before paint. */
export const COMPOSER_HEIGHT_SYNC_EVENT = "pi-n:composer-height-sync";

export function transcriptScrollParent(element: HTMLElement | null, includeSelf = false): HTMLElement | null {
  for (let parent = includeSelf ? element : element?.parentElement; parent; parent = parent.parentElement) {
    if (includeSelf && (parent === document.body || parent === document.documentElement)) break;
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/** Lock following before a prepend commits. The virtualizer preserves the visible
 * row by ID; using scrollHeight deltas here would also count concurrent live output. */
export function markTranscriptPrepend(element: HTMLElement | null): void {
  const parent = transcriptScrollParent(element);
  if (!parent) return;
  parent.dataset.transcriptHistoryReading = "true";
  parent.dispatchEvent(new Event(HISTORY_PREPEND_EVENT));
}

/** A background fill can start while the view follows the bottom, before the
 * reader scrolls up. Decide again when its page commits: if the reader has
 * taken over, lock the prepend so row estimates cannot jump them through the
 * newly loaded history. A still-pinned view keeps following the bottom. */
export function markTranscriptPrependIfReading(element: HTMLElement | null): void {
  const parent = transcriptScrollParent(element);
  if (!parent || isTranscriptPinned(parent)) return;
  if (distanceFromBottom(parent) <= CONVERSATION_BOTTOM_THRESHOLD) return;
  markTranscriptPrepend(element);
}

export function isTranscriptPinned({ dataset }: HTMLElement): boolean {
  return dataset.transcriptScrollMode === "latest" || dataset.transcriptFollowing === "true" ||
    dataset.transcriptPreparing === "true";
}

/** clientLeft includes a mirrored stable gutter. Overlay scrollbars occupy no
 * layout width, so do not treat a button at the right edge as a scrollbar. */
export function isScrollbarPointer(scroller: HTMLElement, event: PointerEvent): boolean {
  const width = scroller.offsetWidth - scroller.clientWidth - scroller.clientLeft;
  const { right } = scroller.getBoundingClientRect();
  return width > 0 ? event.clientX >= right - width : event.target === scroller && event.clientX >= right - 14;
}

export function scrollKeyDirection({ key, shiftKey }: KeyboardEvent): number {
  if (key === " ") return shiftKey ? -1 : 1;
  if (["ArrowUp", "PageUp", "Home"].includes(key)) return -1;
  return ["ArrowDown", "PageDown", "End"].includes(key) ? 1 : 0;
}

/** Vertical scrolling chains to the conversation at a card's edge. Contain
 * horizontal scrolling only when the card actually overflows horizontally:
 * containment on an axis with no scroll range would swallow that gesture. */
export function syncOverscrollContainment(element: HTMLElement | null): void {
  if (!element) return;
  const horizontal = element.scrollWidth > element.clientWidth + 1;
  element.style.overscrollBehaviorY = "auto";
  element.style.overscrollBehaviorX = horizontal ? "contain" : "auto";
}

/** True when a nested scroll area can consume this gesture, or explicitly
 * contains it at its boundary. A chained gesture belongs to the conversation,
 * which must stop following before the browser applies the outer scroll.
 * Touch callers supply the change in scroll direction from consecutive events. */
export function isNestedScrollGesture(event: Event, scroller: HTMLElement | null, touchDeltaY?: number): boolean {
  if (!scroller || typeof getComputedStyle !== "function") return false;
  let direction = touchDeltaY ?? 0;
  if (event.type === "wheel") direction = (event as WheelEvent).deltaY;
  else if (event.type === "keydown") direction = scrollKeyDirection(event as KeyboardEvent);
  const pixelWheel = event.type === "wheel" && !(event as WheelEvent).deltaMode;
  let remaining = pixelWheel ? Math.abs(direction) : 0;
  let node = event.target as HTMLElement | null;
  if (!node || typeof node.closest !== "function") return false;
  for (; node && node !== scroller; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (!/^(auto|scroll|overlay)$/.test(style.overflowY) || node.scrollHeight <= node.clientHeight + 1) continue;
    if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return true;
    // scrollHeight/clientHeight are rounded integers even when the browser's
    // actual scroll range is fractional, so allow a 1px boundary tolerance.
    const available = direction < 0 ? node.scrollTop
      : direction > 0 ? node.scrollHeight - node.clientHeight - node.scrollTop : Infinity;
    if (available <= 1) continue;
    if (!pixelWheel || remaining <= 0) return true;
    // A wheel gesture larger than the remaining inner scroll room chains its
    // overflow into the outer conversation scroller on the same event.
    remaining -= available;
    if (remaining <= 0) return true;
  }
  return false;
}

type GestureListener = (input: { event: WheelEvent | TouchEvent; deltaY: number; entered: boolean }) => void;

function trackGestures(scroller: HTMLElement) {
  const listeners = new Set<GestureListener>();
  let lastY = 0;
  let ownsTouch = false;
  const emit = (event: WheelEvent | TouchEvent, deltaY: number, entered: boolean) => {
    const input = { event, deltaY, entered };
    // An anchor update can synchronously mount or unmount another transcript.
    for (const listener of [...listeners]) if (listeners.has(listener)) listener(input);
  };
  const wheel = (event: WheelEvent) => {
    if (!isNestedScrollGesture(event, scroller)) emit(event, event.deltaY, true);
  };
  const touch = (event: TouchEvent) => {
    const point = event.touches[0];
    if (!point) return;
    const start = event.type === "touchstart";
    const delta = start ? 0 : lastY - point.clientY;
    lastY = point.clientY;
    const entered = start || !ownsTouch;
    ownsTouch = !isNestedScrollGesture(event, scroller, delta);
    if (ownsTouch) emit(event, delta, entered);
  };
  // Rows passing under a stationary pointer get :hover even during inertia.
  // Gate only the visual feedback, once per shared viewport, not per row.
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  const restoreHover = () => {
    if (hoverTimer === undefined) return;
    clearTimeout(hoverTimer);
    hoverTimer = undefined;
    delete scroller.dataset.transcriptScrolling;
  };
  const scroll = () => {
    // Automatic bottom pins can run continuously while a reply streams.
    if (isTranscriptPinned(scroller)) return;
    if (hoverTimer === undefined) scroller.dataset.transcriptScrolling = "true";
    else clearTimeout(hoverTimer);
    hoverTimer = setTimeout(restoreHover, 120);
  };
  scroller.addEventListener("scroll", scroll, { passive: true });
  scroller.addEventListener("wheel", wheel, { passive: true });
  scroller.addEventListener("touchstart", touch, { passive: true });
  scroller.addEventListener("touchmove", touch, { passive: true });
  return { listeners, dispose() {
    restoreHover();
    scroller.removeEventListener("scroll", scroll);
    scroller.removeEventListener("wheel", wheel);
    scroller.removeEventListener("touchstart", touch);
    scroller.removeEventListener("touchmove", touch);
  } };
}

// One direction/ownership decision per native gesture, even when a pane has
// many mounted transcripts. Each consumer still owns its own anchor policy.
const trackers = new WeakMap<HTMLElement, ReturnType<typeof trackGestures>>();
export function observeScrollGestures(scroller: HTMLElement, listener: GestureListener) {
  const tracker = trackers.get(scroller) ?? trackGestures(scroller);
  trackers.set(scroller, tracker);
  tracker.listeners.add(listener);
  return () => {
    if (!tracker.listeners.delete(listener) || tracker.listeners.size) return;
    tracker.dispose();
    trackers.delete(scroller);
  };
}

/** Tell the conversation that streamed card content grew. The owner can pin a
 * following viewport even when no row or scrollHeight change is observed by
 * its generic resize path (for example while a thinking body scrolls inside a
 * fixed-height card). */
export const TRANSCRIPT_CONTENT_GROWTH_EVENT = "pi-n:transcript-content-growth";

/** Pixels of loaded history above the viewport. A negative value means we
 * crossed the gap. Use the revision marker, not a possibly unmounted row or
 * the start of an earlier, already loaded Planner revision. */
export function olderInsertionDistance(element: HTMLElement, scroller: HTMLElement, source?: string): number {
  const boundary = source
    ? element.querySelector<HTMLElement>(`[data-transcript-source-start="${CSS.escape(source)}"]`)
    : null;
  const start = boundary ?? element.querySelector<HTMLElement>(".virtualized-transcript-container") ?? element;
  return scroller.getBoundingClientRect().top + scroller.clientTop - start.getBoundingClientRect().top;
}

/** A response may land immediately at the insertion point or while following
 * the bottom. Otherwise hold it until the reader continues scrolling up. */
export function olderPageFits(element: HTMLElement | null, source?: string): boolean {
  const scroller = transcriptScrollParent(element);
  if (!scroller || !element) return true;
  return scroller.dataset.transcriptFollowing === "true" || scroller.dataset.transcriptPreparing === "true" ||
    olderInsertionDistance(element, scroller, source) <= 1;
}

export function notifyTranscriptContentGrowth(
  element: HTMLElement | null,
  options?: { syncOnly?: boolean },
): void {
  const scroller = transcriptScrollParent(element);
  if (!scroller) return;
  if (options?.syncOnly) {
    scroller.dispatchEvent(new CustomEvent(TRANSCRIPT_CONTENT_GROWTH_EVENT, { detail: { syncOnly: true } }));
  } else {
    scroller.dispatchEvent(new Event(TRANSCRIPT_CONTENT_GROWTH_EVENT));
  }
}

/** New or visibly growing assistant output, including an already-completed
 * forward read. Its owner may recover a layout-induced scroll-up without
 * mistaking the initial mount of historical text for new output. */
export const TRANSCRIPT_FINAL_OUTPUT_EVENT = "pi-n:transcript-final-output";

export function notifyTranscriptFinalOutput(element: HTMLElement | null): void {
  transcriptScrollParent(element)?.dispatchEvent(new Event(TRANSCRIPT_FINAL_OUTPUT_EVENT));
}
