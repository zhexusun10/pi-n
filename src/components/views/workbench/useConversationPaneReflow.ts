import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { ConversationScrollLifecycle } from "../../../services/scrollLifecycle";
import { TRANSCRIPT_SCROLL_ADJUSTED_EVENT } from "../../../services/transcriptScroll";

interface PaneLayout {
  conversationViewKey: string;
  scrollLifecycle: ConversationScrollLifecycle;
  showRightPane: boolean;
  isResizing: boolean;
  reduceMotion: boolean | null;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  isFollowingLayout: () => boolean;
  recordPosition: (scroll: HTMLElement) => void;
}

type RowAnchor = { row: HTMLElement; offset: number };

function visibleRowAnchor(scroll: HTMLElement): RowAnchor | undefined {
  const top = scroll.getBoundingClientRect().top + scroll.clientTop;
  const bottom = top + scroll.clientHeight;
  let partial: RowAnchor | undefined;
  for (const row of scroll.querySelectorAll<HTMLElement>("[data-transcript-id], .chat-message-row")) {
    const rect = row.getBoundingClientRect();
    if (rect.top >= top - 4 && rect.top < bottom) return { row, offset: rect.top - top };
    if (!partial && rect.top < top && rect.bottom > top) partial = { row, offset: rect.top - top };
  }
  return partial;
}

export function useConversationPaneReflow({ conversationViewKey, scrollLifecycle, showRightPane, isResizing, reduceMotion,
  chatScrollRef, isFollowingLayout, recordPosition }: PaneLayout) {
  const conversationPaneRef = useRef<HTMLDivElement>(null);
  const previous = useRef({ conversationViewKey, showRightPane });
  const instantAnchor = useRef<RowAnchor | undefined>(undefined);
  const captureInstantPaneAnchor = useCallback(() => {
    // With reduced motion the DOM already has its final width in the layout
    // effect. Capture the reading position while the old width is still live.
    const scroll = chatScrollRef.current;
    instantAnchor.current = reduceMotion && scroll && !isFollowingLayout() ? visibleRowAnchor(scroll) : undefined;
  }, [reduceMotion, chatScrollRef, isFollowingLayout]);
  useLayoutEffect(() => {
    const captured = instantAnchor.current;
    instantAnchor.current = undefined;
    const before = previous.current;
    previous.current = { conversationViewKey, showRightPane };
    if (before.conversationViewKey !== conversationViewKey || before.showRightPane === showRightPane ||
      scrollLifecycle.owner || isResizing || isFollowingLayout() || (reduceMotion && !captured)) return;

    // Let the column follow the actual CSS divider, including reversals. The
    // normal viewport observer already keeps a following reader at the bottom.
    const pane = conversationPaneRef.current;
    const scroll = chatScrollRef.current;
    if (!pane || !scroll) return;
    const transitions = reduceMotion ? [] : pane.getAnimations().filter(animation => "transitionProperty" in animation &&
      (animation.transitionProperty === "width" || animation.transitionProperty === "max-width"));
    if (!transitions.length && !captured) return;
    const anchor = captured ?? visibleRowAnchor(scroll);
    if (!anchor || !scroll.contains(anchor.row)) return;
    const { row } = anchor;
    const top = scroll.getBoundingClientRect().top + scroll.clientTop + anchor.offset;
    const operation = scrollLifecycle.begin("pane", false);
    let notifying = false;
    const sync = operation.guard(() => {
      if (notifying || isFollowingLayout() || !row.isConnected || chatScrollRef.current !== scroll) return;
      const delta = row.getBoundingClientRect().top - top;
      if (Math.abs(delta) <= 0.5) return;
      const before = scroll.scrollTop;
      scroll.scrollTop += Math.round(delta);
      if (scroll.scrollTop === before) return;
      recordPosition(scroll);
      notifying = true;
      try { scroll.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT)); }
      finally { notifying = false; }
    });
    if (!transitions.length) {
      sync();
      operation.end();
      return;
    }
    // Read the animated layout before paint; resizing many history rows can
    // also clamp scrollTop or trigger another virtual-list commit in this frame.
    const tick = () => { operation.frame(tick); sync(); };
    operation.frame(tick);
    scroll.addEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, sync);
    operation.onEnd(() => scroll.removeEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, sync));
    void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => { sync(); operation.end(); });
    return () => operation.end("dispose");
  }, [conversationViewKey, scrollLifecycle, showRightPane, isResizing, reduceMotion, chatScrollRef, isFollowingLayout, recordPosition]);
  return { conversationPaneRef, captureInstantPaneAnchor };
}
