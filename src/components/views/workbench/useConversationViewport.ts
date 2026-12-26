import React, { useRef, useState, useEffect, useLayoutEffect, useCallback } from "react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import type { Snapshot, PlanRouteType, Execution, ChatMessage } from "../../../types";
import { captureViewScrollState, resolveViewScroll, CONVERSATION_BOTTOM_THRESHOLD, distanceFromBottom as remainingScroll, type ViewScrollState } from "../../../services/conversationScroll";
import {
  beginCardsTransitionAnchor, cancelCardsTransitionAnchor, cardsTransitionFor, finishCardsTransitionAnchor,
  prepareLiveCardsExpand, CARDS_TRANSITION_MAX_DURATION_MS, type CardsTransitionPhase,
} from "../../activity-summary/transitionCoordinator";
import { getConversationViewport } from "../../AnimatedDisclosure";
import { setCollapseCards } from "../../../services/displayPreferences";
import {
  COMPOSER_HEIGHT_SYNC_EVENT, HISTORY_PREPEND_EVENT, TRANSCRIPT_CONTENT_GROWTH_EVENT,
  TRANSCRIPT_FINAL_OUTPUT_EVENT, TRANSCRIPT_READING_TARGET_EVENT, TRANSCRIPT_SCROLL_ADJUSTED_EVENT, isNestedScrollGesture,
  isScrollbarPointer, observeScrollGestures, scrollKeyDirection, transcriptReadingTarget,
} from "../../../services/transcriptScroll";
import { TRANSCRIPT_REVEAL_FALLBACK_MS } from "../../../services/transcriptPaging";
import { MESSAGE_FADE_MS } from "../../../services/messageAnimations";
import { smoothScrollToLatest } from "../../../services/smoothConversationScroll";
import type { PlannerStreamState } from "../../../services/plannerStream";
import { waitForTranscriptImages } from "./pendingTranscriptImages";
import { useConversationPaneReflow } from "./useConversationPaneReflow";
import { useRecordExpansion } from "./useRecordExpansion";
import { observeWorkbenchScrollbar } from "../../ui/edgeScrollbar";

// Only a persistent message can anchor the swap between summaries and cards.
// Ignore selections outside the viewport (including behind the composer).
function visibleReadingRow(scroller: HTMLElement, target = transcriptReadingTarget(scroller)) {
  const row = target?.closest(".chat-message-row")?.closest<HTMLElement>("[data-transcript-id]");
  if (!row || !target) return null;
  // The footer preserves focus on mousedown. A previously clicked Markdown
  // link or copy button is not a request to keep that message on screen.
  const selection = scroller.ownerDocument.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed && scroller.contains(selection.anchorNode)
    ? selection.getRangeAt(0) : null;
  if (!range && !target.matches(":focus-visible")) return null;
  const rect = (range ?? target).getBoundingClientRect();
  const view = getConversationViewport(scroller);
  return rect.bottom > view.top && rect.top < view.bottom ? row : null;
}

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

interface ConversationViewportOptions {
  state: Snapshot;
  conversationViewKey: string;
  currentRunKey: string;
  selected: string;
  hasSelectedNode: boolean;
  isUnrunNode: boolean;
  isPlanning: boolean;
  failureNoticeKey: string;
  hidePlannerResultCards: boolean;
  plannerStream: Pick<PlannerStreamState, "plannerText" | "plannerThinking" | "items">;
  effectiveMessages: readonly ChatMessage[];
  execution?: Execution;
  foregroundExecution?: Pick<Execution, "id" | "status">;
  routeType: PlanRouteType;
  showExecutionRecords: boolean;
  showExecutionOverview: boolean;
  savedPlannerCount: number;
  savedPlannerKey: string;
  useSavedPlanner: boolean;
  readySavedPlannerViewKey: string;
  extendsReadyPlannerHistory: boolean;
  cardsCollapsed: boolean;
  layout: Pick<Parameters<typeof useConversationPaneReflow>[0], "showRightPane" | "isResizing" | "reduceMotion">;
}

export function useConversationViewport({
  state, conversationViewKey, currentRunKey, selected, hasSelectedNode, isUnrunNode, isPlanning,
  failureNoticeKey, hidePlannerResultCards, plannerStream, effectiveMessages, execution,
  foregroundExecution, routeType, showExecutionRecords, showExecutionOverview, savedPlannerCount,
  savedPlannerKey, useSavedPlanner, readySavedPlannerViewKey, extendsReadyPlannerHistory, cardsCollapsed,
  layout,
}: ConversationViewportOptions) {
  const { reduceMotion } = layout;
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const failureNoticeRef = useRef<HTMLDivElement>(null);
  const expandedCardObserverRef = useRef<ResizeObserver | null>(null);
  const expandedCardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceDetailsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isUserScrolledUpRef = useRef(false);
  // Distinguish a real reader gesture from a layout-induced scroll-up. Only a
  // gesture should prevent later final output from reclaiming the bottom.
  const userScrolledAwayRef = useRef(false);
  const shouldFollowOutput = useStableCallback(() => !isUnrunNode && !isUserScrolledUpRef.current);
  const lastScrollTopRef = useRef(0);
  const executionSwapScrollRef = useRef<{ execId?: string; pending: number | null }>({ pending: null });
  const editFollowRequestRef = useRef(0);
  const prevScrollHeightRef = useRef(0);
  // A pane resize changes how much of the newest output is visible without
  // changing scrollHeight. Followers must re-pin the bottom instead of leaving
  // a tall streaming card anchored at its header.
  const prevViewportRef = useRef<{ width: number; height: number } | null>(null);
  const lastChatViewportRef = useRef<{ width: number; height: number } | null>(null);
  const prevViewKeyRef = useRef("");
  const suppressAutoScrollRef = useRef(false);
  const resetChatScrollFrameRef = useRef<number | null>(null);
  const revealChatFrameRef = useRef<number | null>(null);
  const revealImagesCleanupRef = useRef<(() => void) | null>(null);
  const revealingGenerationRef = useRef(-1);
  const contentGrowthFrameRef = useRef<number | null>(null);
  const [readyConversationKey, setReadyConversationKey] = useState("");
  const isConversationReady = readyConversationKey === conversationViewKey;
  const livePlanningRunRef = useRef<{ key: string; active: boolean }>({ key: currentRunKey, active: isPlanning });
  if (livePlanningRunRef.current.key !== currentRunKey) {
    livePlanningRunRef.current = { key: currentRunKey, active: isPlanning };
  } else if (isPlanning) {
    livePlanningRunRef.current.active = true;
  }
  const wasLivePlanning = livePlanningRunRef.current.active;
  // Fade the scroll viewport as one layer after history and its initial scroll
  // settle, so messages, session details, and result cards reveal together
  // without a duplicate inner opacity layer.
  const conversationRevealStyle: React.CSSProperties = {
    opacity: isConversationReady ? 1 : 0,
    transition: isConversationReady && !reduceMotion
      ? `opacity ${MESSAGE_FADE_MS}ms cubic-bezier(0.4, 0, 0.2, 1), var(--scrollbar-fade)` : "none",
  };
  const activeConversationViewRef = useRef(conversationViewKey);
  const conversationGenerationRef = useRef(0);
  const isScrollingToBottomRef = useRef(false);
  const latestScrollRef = useRef<(() => void) | null>(null);
  const setUserScrolledUp = useStableCallback((scrolledUp: boolean) => {
    isUserScrolledUpRef.current = scrolledUp;
    if (!scrolledUp) userScrolledAwayRef.current = false;
    const el = chatScrollRef.current;
    if (!el) return;
    // Drive the virtualizer's bottom pin imperatively as well: follow state can
    // change from a scroll event without a React render, and a measured row in
    // a tall streaming card must not remain the de facto scroll anchor.
    if (!scrolledUp && !isUnrunNode) el.dataset.transcriptFollowing = "true";
    else delete el.dataset.transcriptFollowing;
    // The first page may already be visible while older history is still
    // filling. Keep the virtualizer bottom-pinned throughout that fill; a
    // programmatic scroll must not clear the declarative preparation flag.
    if (scrolledUp || (!isPreparingConversationRef.current && !initialFillPending)) delete el.dataset.transcriptPreparing;
    else el.dataset.transcriptPreparing = "true";
  });
  const stopLatestScroll = useCallback(() => {
    if (latestScrollRef.current) {
      latestScrollRef.current();
      latestScrollRef.current = null;
      setUserScrolledUp(true);
    }
    isScrollingToBottomRef.current = false;
  }, [setUserScrolledUp]);
  const userGestureUpRef = useRef(false);
  const historyReadingRef = useRef(false);
  const focusScrollPendingRef = useRef(false);
  // A held pointer (text selection, autoscroll, scrollbar drag) owns the scroll
  // position; only layout without any held pointer may reclaim the bottom.
  const pointerHeldRef = useRef(false);
  const scrollbarGestureRef = useRef<{
    pointerId: number; startTop: number; wasFollowing: boolean; wasScrolledUp: boolean;
    wasAway: boolean; wasGestureUp: boolean; movedUp: boolean;
  } | null>(null);
  const resumeFollowingAfterLayoutScroll = useStableCallback(() => {
    if (isUserScrolledUpRef.current && !userScrolledAwayRef.current && !historyReadingRef.current) {
      userGestureUpRef.current = false;
      setUserScrolledUp(false);
    }
  });
  const isPreparingConversationRef = useRef(true);
  const recoverOnContentFrameRef = useRef(false);
  const pinContentBottom = useStableCallback((recoverLayoutScroll = false) => {
    const el = chatScrollRef.current;
    if (!el || suppressAutoScrollRef.current || latestScrollRef.current) return;
    if (recoverLayoutScroll) resumeFollowingAfterLayoutScroll();
    if (!shouldFollowOutput()) return;
    const height = el.scrollHeight;
    if (height - el.scrollTop - el.clientHeight <= 0.5) {
      // Keep the ResizeObserver baseline current when height shrank or stayed
      // within the viewport (e.g. working indicator animating inside
      // `margin-top: auto`), preventing redundant follow-up scroll writes.
      lastScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = height;
      return;
    }
    el.scrollTop = height;
    lastScrollTopRef.current = el.scrollTop;
    prevScrollHeightRef.current = height;
  });
  const scheduleContentPin = useStableCallback((recoverLayoutScroll: boolean) => {
    // A final-output event may follow a normal growth event in the same frame.
    // Preserve the stronger recovery request when coalescing them.
    recoverOnContentFrameRef.current ||= recoverLayoutScroll;
    if (contentGrowthFrameRef.current !== null) return;
    contentGrowthFrameRef.current = requestAnimationFrame(() => {
      contentGrowthFrameRef.current = null;
      const recover = recoverOnContentFrameRef.current;
      recoverOnContentFrameRef.current = false;
      pinContentBottom(recover);
    });
  });
  const [readyForegroundExecution, setReadyForegroundExecution] = useState("");
  // The first-byte reveal must not let the viewport jump when older pages are
  // auto-filled behind it. Track the transcripts still filling their initial
  // viewport so the scroller keeps pinning the newest rows to the bottom.
  const [loadingExecutionIds, setLoadingExecutionIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [plannerHistoryLoading, setPlannerHistoryLoading] = useState(false);
  const handleExecutionLoadingChange = useCallback((execId: string, loading: boolean) => {
    setLoadingExecutionIds(previous => {
      if (previous.has(execId) === loading) return previous;
      const next = new Set(previous);
      if (loading) next.add(execId); else next.delete(execId);
      return next;
    });
  }, []);
  const initialFillPending = loadingExecutionIds.size > 0 || plannerHistoryLoading;
  const scrollBottomBtnRef = useRef<HTMLButtonElement>(null);
  const setScrollBottomVisible = useCallback((visible: boolean) => {
    const btn = scrollBottomBtnRef.current;
    if (btn && btn.classList.contains("visible") !== visible) {
      btn.classList.toggle("visible", visible);
    }
  }, []);
  const conversationScrollStateRef = useRef<Map<string, ViewScrollState>>(new Map());
  // Planner byte windows and scroll positions survive Node and form navigation.
  // Keep their row measurements too, or a restored pixel offset points at different
  // rows when the virtualizer replaces estimates on remount.
  const plannerRowHeightsRef = useRef(new Map<string, number>());
  const previousNodeViewRef = useRef(Boolean(selected));

  if (activeConversationViewRef.current !== conversationViewKey) {
    if (previousNodeViewRef.current) {
      // Node views intentionally reopen at their newest output, even when a
      // recent byte window survives in the LRU. Only Planner positions persist.
      conversationScrollStateRef.current.delete(activeConversationViewRef.current);
    } else if (chatScrollRef.current && activeConversationViewRef.current) {
      const scroll = chatScrollRef.current;
      const saved = captureViewScrollState(scroll, isUserScrolledUpRef.current);
      if (saved.isUserScrolledUp) {
        const viewport = scroll.getBoundingClientRect();
        const rows = [...scroll.querySelectorAll<HTMLElement>(".planning-activity [data-transcript-id]")];
        const row = rows.find(item => {
          const bounds = item.getBoundingClientRect();
          return bounds.top >= viewport.top - 4 && bounds.top < viewport.bottom;
        }) ?? rows.find(item => {
          const bounds = item.getBoundingClientRect();
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
        });
        if (row?.dataset.transcriptId) saved.anchor = { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top - viewport.top };
      }
      conversationScrollStateRef.current.set(activeConversationViewRef.current, saved);
    }
    previousNodeViewRef.current = Boolean(selected);
    activeConversationViewRef.current = conversationViewKey;
    conversationGenerationRef.current += 1;
    editFollowRequestRef.current += 1;
    executionSwapScrollRef.current = { pending: null };
    if (revealChatFrameRef.current !== null) {
      cancelAnimationFrame(revealChatFrameRef.current);
      revealChatFrameRef.current = null;
    }
    revealImagesCleanupRef.current?.();
    revealImagesCleanupRef.current = null;
    revealingGenerationRef.current = -1;
    expandedCardObserverRef.current?.disconnect();
    expandedCardObserverRef.current = null;
    if (expandedCardTimerRef.current !== null) {
      clearTimeout(expandedCardTimerRef.current);
      expandedCardTimerRef.current = null;
    }
    if (workspaceDetailsTimerRef.current !== null) {
      clearTimeout(workspaceDetailsTimerRef.current);
      workspaceDetailsTimerRef.current = null;
    }
    const saved = conversationScrollStateRef.current.get(conversationViewKey);
    isUserScrolledUpRef.current = saved?.isUserScrolledUp ?? false;
    userScrolledAwayRef.current = saved?.isUserScrolledUp ?? false;
    historyReadingRef.current = false;
    if (chatScrollRef.current) delete chatScrollRef.current.dataset.transcriptHistoryReading;
    suppressAutoScrollRef.current = false;
    isPreparingConversationRef.current = true;
  }

  const handleChatScroll = useCallback(() => {
    if (!chatScrollRef.current) return;
    if (suppressAutoScrollRef.current || isPreparingConversationRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = chatScrollRef.current;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    const showLatest = !isUnrunNode && distanceFromBottom > clientHeight / 2;
    // A pane resize can move scrollTop while the browser reflows rows. That is
    // not a reader gesture, and mistaking it for one would stop following just
    // as a tall streaming reasoning card reaches the middle of the viewport.
    const viewport = { width: chatScrollRef.current.clientWidth, height: clientHeight };
    const previousViewport = lastChatViewportRef.current;
    const viewportChanged = previousViewport !== null &&
      (previousViewport.width !== viewport.width || previousViewport.height !== viewport.height);
    lastChatViewportRef.current = viewport;
    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;

    const isScrollingUp = scrollTop < prevScrollTop - 1;
    if (latestScrollRef.current) { setScrollBottomVisible(false); return; }
    if (historyReadingRef.current) {
      setScrollBottomVisible(showLatest);
      return;
    }
    const scrollbarGesture = scrollbarGestureRef.current;
    if (scrollbarGesture) {
      if (isScrollingUp) {
        if (distanceFromBottom <= 2 && scrollHeight < prevScrollHeightRef.current) {
          // Browser bottom-clamp after content shrank while still at the bottom
          // is not an upward scrollbar drag; rebase the gesture baseline.
          scrollbarGesture.startTop = scrollTop;
        } else {
          scrollbarGesture.movedUp = true;
        }
      }
      prevScrollHeightRef.current = scrollHeight;
      // Keep the gesture locked until pointerup, including the first few
      // pixels inside the bottom threshold and output arriving during a drag.
      setScrollBottomVisible(isUserScrolledUpRef.current && showLatest);
      return;
    }
    if (focusScrollPendingRef.current && isScrollingUp && distanceFromBottom > CONVERSATION_BOTTOM_THRESHOLD) {
      userScrolledAwayRef.current = true;
      userGestureUpRef.current = true;
    }

    // When near bottom, definitely lock to bottom state (prevent elastic bounce from locking scrolled-up)
    if (distanceFromBottom <= CONVERSATION_BOTTOM_THRESHOLD && !userGestureUpRef.current) {
      isScrollingToBottomRef.current = false;
      setUserScrolledUp(false);
      setScrollBottomVisible(false);
      return;
    }

    if (distanceFromBottom <= CONVERSATION_BOTTOM_THRESHOLD && userGestureUpRef.current &&
        prevScrollTop >= 0 && scrollTop > 0.5 && scrollTop > prevScrollTop + 0.5) {
      userGestureUpRef.current = false;
      setUserScrolledUp(false);
      isScrollingToBottomRef.current = false;
      setScrollBottomVisible(false);
      return;
    }

    if (isScrollingToBottomRef.current) {
      // While programmatically scrolling to bottom, keep following down until
      // reaching the bottom threshold. Do not allow sub-pixel offset jitter or
      // intermediate row height shifts to abort the scroll down.
      return;
    }

    if (isScrollingUp && distanceFromBottom > CONVERSATION_BOTTOM_THRESHOLD) {
      if (viewportChanged) {
        setScrollBottomVisible(isUserScrolledUpRef.current && showLatest);
        return;
      }
      if (!userScrolledAwayRef.current && !historyReadingRef.current && !pointerHeldRef.current) {
        // Rows above the viewport can clamp scrollTop upwards without any
        // reader gesture (for example a streaming card reflowing or a card
        // remounting). Keep following and restore the bottom instead of
        // leaving the conversation parked on an older card's title.
        if (!shouldFollowOutput()) setUserScrolledUp(false);
        pinContentBottom();
        scheduleContentPin(false);
        setScrollBottomVisible(false);
        return;
      }
      setUserScrolledUp(true);
      setScrollBottomVisible(showLatest);
      return;
    }

    // A resize or a newly mounted transcript can change the distance without
    // any user scroll. Do not mistake that for an intentional scroll-up.
    setScrollBottomVisible(isUserScrolledUpRef.current && showLatest);
  }, [isUnrunNode, setScrollBottomVisible, setUserScrolledUp]);

  const scrollToBottom = useCallback(() => {
    stopLatestScroll();
    // Explicit Latest takes over from any card reveal/collapse still in flight.
    expandedCardObserverRef.current?.disconnect();
    expandedCardObserverRef.current = null;
    if (expandedCardTimerRef.current !== null) clearTimeout(expandedCardTimerRef.current);
    expandedCardTimerRef.current = null;
    suppressAutoScrollRef.current = false;
    historyReadingRef.current = false;
    if (chatScrollRef.current) delete chatScrollRef.current.dataset.transcriptHistoryReading;
    setUserScrolledUp(false);
    userGestureUpRef.current = false;
    isScrollingToBottomRef.current = true;
    setScrollBottomVisible(false);
    const el = chatScrollRef.current;
    if (!el) return;
    latestScrollRef.current = smoothScrollToLatest(el, () => {
      latestScrollRef.current = null;
      isScrollingToBottomRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      setScrollBottomVisible(false);
    });
  }, [stopLatestScroll, setScrollBottomVisible, setUserScrolledUp]);

  // The failure notice and the reinstated result cards are siblings of the
  // transcript, so mounting them changes the scroller's content without
  // resizing the observed stream. A follower must be taken to the failure the
  // turn reports instead of being left at the top of a conversation whose live
  // rows were replaced by a shorter durable replay. A reader who deliberately
  // scrolled away keeps their position.
  useLayoutEffect(() => {
    if (!failureNoticeKey) return;
    const el = chatScrollRef.current;
    if (!el) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const notice = failureNoticeRef.current;
        if (!notice || !shouldFollowOutput()) return;
        const pane = el.getBoundingClientRect();
        const noticeBox = notice.getBoundingClientRect();
        if (noticeBox.top >= pane.top && noticeBox.bottom <= pane.bottom) return;
        el.scrollTop += Math.round(noticeBox.bottom > pane.bottom
          ? noticeBox.bottom - pane.bottom + 12
          : noticeBox.top - pane.top - 12);
        lastScrollTopRef.current = el.scrollTop;
        prevScrollHeightRef.current = el.scrollHeight;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [failureNoticeKey, hidePlannerResultCards, shouldFollowOutput]);

  const followSubmittedMessage = useCallback(() => {
    stopLatestScroll();
    historyReadingRef.current = false;
    if (chatScrollRef.current) delete chatScrollRef.current.dataset.transcriptHistoryReading;
    setUserScrolledUp(false);
    userScrolledAwayRef.current = false;
    userGestureUpRef.current = false;
    isScrollingToBottomRef.current = true;
    setScrollBottomVisible(false);
  }, [stopLatestScroll, setScrollBottomVisible, setUserScrolledUp]);

  // Keep the preview in place until the edit is accepted. Then follow the
  // in-flow session bar (including Working and the composer inset) just like
  // a new send, unless the reader has since moved or switched conversations.
  const prepareEditFollow = useCallback(() => {
    const request = ++editFollowRequestRef.current;
    return () => {
      if (request !== editFollowRequestRef.current || !chatScrollRef.current) return;
      executionSwapScrollRef.current.pending = null;
      conversationScrollStateRef.current.delete(conversationViewKey);
      followSubmittedMessage();
      pinContentBottom();
    };
  }, [conversationViewKey, followSubmittedMessage, pinContentBottom]);

  // Listen to wheel and touch gestures on chat scroll container to immediately lock auto-scroll upon upward scrolling
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;

    const stopLatestForReader = () => {
      const interrupted = latestScrollRef.current !== null;
      stopLatestScroll();
      if (interrupted) {
        userScrolledAwayRef.current = true;
        userGestureUpRef.current = true;
      }
    };
    // An upward input on an empty/short conversation cannot move the reader
    // away. Do not let it disable following before the first output arrives.
    const applyReaderIntent = (direction: number) => {
      stopLatestForReader();
      // A real reader gesture takes over from any pending edit-swap restore.
      if (direction) {
        editFollowRequestRef.current += 1;
        executionSwapScrollRef.current.pending = null;
      }
      if (direction < 0 && (el.scrollTop > 1 || remainingScroll(el) > CONVERSATION_BOTTOM_THRESHOLD)) {
        userScrolledAwayRef.current = true;
        userGestureUpRef.current = true;
        setUserScrolledUp(true);
      } else if (direction > 0) {
        historyReadingRef.current = false;
        delete el.dataset.transcriptHistoryReading;
        if (remainingScroll(el) <= 2) {
          userGestureUpRef.current = false;
          setUserScrolledUp(false);
        } else if (suppressAutoScrollRef.current) {
          // The transition owns scrollTop until handoff. Its final position
          // becomes the new baseline, so the scroll handler won't see this
          // downward movement. Let it check the bottom again on release.
          userGestureUpRef.current = false;
        }
      }
      if (direction) cardsTransitionFor(el)?.onScrollGesture(direction);
    };
    const releaseScrollbar = observeWorkbenchScrollbar(el);
    const releaseGestures = observeScrollGestures(el, ({ event, deltaY }) => {
      // Even a small upward wheel movement releases the bottom pin. Touch
      // coordinates need a little tolerance for stationary fingers.
      const moving = event.type === "wheel" ? deltaY < 0 || deltaY > 0.5 : Math.abs(deltaY) > 1;
      applyReaderIntent(moving ? deltaY : 0);
    });

    const onHistoryPrepend = () => {
      stopLatestScroll();
      historyReadingRef.current = true;
      userScrolledAwayRef.current = true;
      userGestureUpRef.current = true;
      setUserScrolledUp(true);
      isScrollingToBottomRef.current = false;
    };
    const onContentGrowth = (event: Event) => {
      pinContentBottom();
      if (!(event instanceof CustomEvent && event.detail?.syncOnly)) {
        scheduleContentPin(false);
      }
    };
    const onFinalOutput = () => {
      // The answer is the newest information. Recover a layout-induced scroll
      // up here, but leave a real reader gesture alone.
      pinContentBottom(true);
      scheduleContentPin(true);
    };
    // Row-height compensation is not the reader scrolling down. Record its
    // position before the browser dispatches the resulting scroll event.
    const onTranscriptScrollAdjusted = () => {
      lastScrollTopRef.current = el.scrollTop;
      if (scrollbarGestureRef.current) {
        scrollbarGestureRef.current.startTop = el.scrollTop;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, [contenteditable=true]") ||
          (event.key === " " && target.closest("button, [role=button]"))) return;
      if (isNestedScrollGesture(event, el)) return;
      const direction = scrollKeyDirection(event);
      if (direction) applyReaderIntent(direction);
    };
    // Selection and Tab navigation can start on the newest line, without
    // moving scrollTop. Give them the same priority as an upward gesture,
    // including over a final-output recovery already queued for this frame.
    let readingTarget: Element | null = null;
    let pausedFollow = false;
    const syncReadingTarget = () => {
      let target = transcriptReadingTarget(el);
      if (target === readingTarget) return;
      if (target && target === document.activeElement) {
        // An offscreen focus({ preventScroll: true }) is not navigation.
        const bounds = target.getBoundingClientRect(), viewport = el.getBoundingClientRect();
        if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) target = null;
      }
      if (!target) {
        // Blur/deselect before any growth is a no-op. Never jump over text
        // that arrived while reading; Latest or scrolling down resumes follow.
        if (pausedFollow && !historyReadingRef.current && !scrollbarGestureRef.current && remainingScroll(el) <= 2) {
          userGestureUpRef.current = false;
          setUserScrolledUp(false);
          cardsTransitionFor(el)?.setReadingRow(null);
        }
        readingTarget = null;
        pausedFollow = false;
        return;
      }
      if (!readingTarget) pausedFollow = shouldFollowOutput();
      readingTarget = target;
      // A scroll that put this control or selection in view can still have a
      // queued event. Only movement after this point can resume following.
      lastScrollTopRef.current = el.scrollTop;
      stopLatestForReader();
      userScrolledAwayRef.current = true;
      userGestureUpRef.current = true;
      setUserScrolledUp(true);
      const transition = cardsTransitionFor(el);
      if (transition) {
        const row = visibleReadingRow(el, target);
        if (row) transition.setReadingRow(row);
      }
      el.dispatchEvent(new CustomEvent(TRANSCRIPT_READING_TARGET_EVENT, { detail: target }));
    };
    let focusFrame: number | null = null;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === el) return;
      syncReadingTarget();
      if (target.matches(".workspace-details-trigger:focus-visible") && cardsTransitionFor(el)?.setReadingRow(null)) {
        // Tab returned to the footer. Check for Latest at its settled position.
        userGestureUpRef.current = false;
      }
      if (latestScrollRef.current) stopLatestForReader();
      const distance = remainingScroll(el);
      // Browsers can scroll the focused element into view before focusin and
      // dispatch the outer scroll event afterwards. That is reader navigation,
      // not a layout shift, even though no wheel or arrow key was involved.
      if (el.scrollTop < lastScrollTopRef.current - 1 && distance > CONVERSATION_BOTTOM_THRESHOLD) {
        userScrolledAwayRef.current = true;
        userGestureUpRef.current = true;
        isScrollingToBottomRef.current = false;
        setUserScrolledUp(true);
      } else if (target.getBoundingClientRect().top < el.getBoundingClientRect().top) {
        // Some browsers scroll after focusin. Lock only if a scroll actually
        // occurs; focus({ preventScroll: true }) must not disable following.
        focusScrollPendingRef.current = true;
        if (focusFrame !== null) cancelAnimationFrame(focusFrame);
        focusFrame = requestAnimationFrame(() => {
          focusFrame = null;
          focusScrollPendingRef.current = false;
        });
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      editFollowRequestRef.current += 1;
      stopLatestForReader();
      pointerHeldRef.current = true;
      if (isNestedScrollGesture(event, el) || scrollbarGestureRef.current) return;
      if (isScrollbarPointer(el, event)) {
        scrollbarGestureRef.current = { pointerId: event.pointerId, startTop: el.scrollTop,
          wasFollowing: shouldFollowOutput(), wasScrolledUp: isUserScrolledUpRef.current,
          wasAway: userScrolledAwayRef.current, wasGestureUp: userGestureUpRef.current, movedUp: false };
        // Pause immediately so row measurements cannot fight a scrollbar drag.
        // A stationary click will restore the previous state on pointerup.
        userScrolledAwayRef.current = true;
        userGestureUpRef.current = true;
        setUserScrolledUp(true);
      }
    };
    const onPointerUp = (event: PointerEvent) => {
      // A double-click can select a word before selectionchange is delivered.
      if (pointerHeldRef.current && cardsTransitionFor(el) && el.ownerDocument.getSelection()?.isCollapsed === false) {
        syncReadingTarget();
      }
      pointerHeldRef.current = false;
      const gesture = scrollbarGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      scrollbarGestureRef.current = null;
      const distance = remainingScroll(el);
      const clampedAtBottom = gesture.wasFollowing && !gesture.movedUp && distance <= 2;
      const movedUp = gesture.movedUp || (!clampedAtBottom && el.scrollTop < gesture.startTop - 1);
      const reachedBottom = el.scrollTop > gesture.startTop + 1 && distance <= CONVERSATION_BOTTOM_THRESHOLD;
      if ((gesture.wasFollowing && !movedUp) || reachedBottom) {
        historyReadingRef.current = false;
        delete el.dataset.transcriptHistoryReading;
        userGestureUpRef.current = false;
        setUserScrolledUp(false);
        if (gesture.wasFollowing) pinContentBottom();
      } else if (!movedUp) {
        userScrolledAwayRef.current = gesture.wasAway;
        userGestureUpRef.current = gesture.wasGestureUp;
        setUserScrolledUp(gesture.wasScrolledUp);
      }
    };
    el.addEventListener(HISTORY_PREPEND_EVENT, onHistoryPrepend);
    el.addEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, onContentGrowth);
    el.addEventListener(TRANSCRIPT_FINAL_OUTPUT_EVENT, onFinalOutput);
    el.addEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, onTranscriptScrollAdjusted);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", syncReadingTarget);
    document.addEventListener("selectionchange", syncReadingTarget);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    el.addEventListener("keydown", onKeyDown);

    return () => {
      el.removeEventListener(HISTORY_PREPEND_EVENT, onHistoryPrepend);
      el.removeEventListener(TRANSCRIPT_CONTENT_GROWTH_EVENT, onContentGrowth);
      el.removeEventListener(TRANSCRIPT_FINAL_OUTPUT_EVENT, onFinalOutput);
      el.removeEventListener(TRANSCRIPT_SCROLL_ADJUSTED_EVENT, onTranscriptScrollAdjusted);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", syncReadingTarget);
      document.removeEventListener("selectionchange", syncReadingTarget);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      scrollbarGestureRef.current = null;
      pointerHeldRef.current = false;
      focusScrollPendingRef.current = false;
      if (focusFrame !== null) cancelAnimationFrame(focusFrame);
      el.removeEventListener("keydown", onKeyDown);
      releaseScrollbar();
      releaseGestures();
      if (contentGrowthFrameRef.current !== null) {
        cancelAnimationFrame(contentGrowthFrameRef.current);
        contentGrowthFrameRef.current = null;
      }
      recoverOnContentFrameRef.current = false;
    };
  }, [conversationViewKey, pinContentBottom, resumeFollowingAfterLayoutScroll, scheduleContentPin, stopLatestScroll, setUserScrolledUp, shouldFollowOutput]);

  const { collapsedAttemptIds, openedAttemptIds, handleExpandableContentChange, handleToggleAttempt, isAttemptExpanded } = useRecordExpansion({
    selected, runId: state.runId, handleChatScroll, setUserScrolledUp,
    shouldFollowOutput, chatScrollRef, suppressAutoScrollRef, expandedCardTimerRef, expandedCardObserverRef,
    conversationGenerationRef, userScrolledAwayRef, userGestureUpRef, lastScrollTopRef, prevScrollHeightRef,
  });

  useLayoutEffect(() => {
    const view = chatScrollRef.current?.parentElement;
    const composer = view?.querySelector<HTMLElement>(".pane-bottom-chat");
    if (!view || !composer) return;
    let wasExpanded = false;
    const update = () => {
      const box = composer.querySelector<HTMLElement>(".prompt-box-container");
      const isExpanded = Boolean(box?.classList.contains("expanded"));
      const isResizing = Boolean(box?.hasAttribute("data-resizing"));
      if (isExpanded) {
        // The 80dvh expanded editor is an overlay; keep the conversation's
        // scroll padding at its pre-expanded height instead of shoving content
        // off the top of the viewport and dropping it back down on collapse.
        wasExpanded = true;
        return;
      }
      if (isResizing && wasExpanded) return;
      if (!isResizing) wasExpanded = false;
      const composerHeight = Math.round(composer.getBoundingClientRect().height);
      view.style.setProperty("--composer-height", `${composerHeight}px`);
      // Also track the settled (collapsed and idle) composer height. The Latest
      // button anchors to it while the input box is expanding so it fades out in
      // place instead of riding the growing height; it never binds this while
      // collapsing (.expanded is gone), so it still lands at rest on reveal.
      if (!isResizing) {
        view.style.setProperty("--composer-height-resting", `${composerHeight}px`);
      }
      // The composer is overlaid; changing its height changes the scroll area's
      // bottom padding without resizing the observed transcript content.
      const scroll = chatScrollRef.current;
      if (scroll && !suppressAutoScrollRef.current && !latestScrollRef.current &&
          (shouldFollowOutput() || isScrollingToBottomRef.current)) {
        scroll.scrollTop = scroll.scrollHeight;
        lastScrollTopRef.current = scroll.scrollTop;
        prevScrollHeightRef.current = scroll.scrollHeight;
        setScrollBottomVisible(false);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(composer);
    view.addEventListener(COMPOSER_HEIGHT_SYNC_EVENT, update);
    return () => {
      view.removeEventListener(COMPOSER_HEIGHT_SYNC_EVENT, update);
      observer.disconnect();
    };
  }, [conversationViewKey, setScrollBottomVisible, shouldFollowOutput]);

  useEffect(() => () => {
    expandedCardObserverRef.current?.disconnect();
    if (expandedCardTimerRef.current !== null) clearTimeout(expandedCardTimerRef.current);
    if (workspaceDetailsTimerRef.current !== null) clearTimeout(workspaceDetailsTimerRef.current);
    stopLatestScroll();
    if (resetChatScrollFrameRef.current !== null) {
      cancelAnimationFrame(resetChatScrollFrameRef.current);
      resetChatScrollFrameRef.current = null;
    }
    if (revealChatFrameRef.current !== null) {
      cancelAnimationFrame(revealChatFrameRef.current);
      revealChatFrameRef.current = null;
    }
    revealImagesCleanupRef.current?.();
    revealImagesCleanupRef.current = null;
    revealingGenerationRef.current = -1;
  }, []);

  const handleWorkspaceDetailsBeforeToggle = useCallback(() => {
    suppressAutoScrollRef.current = true;
    if (chatScrollRef.current) {
      prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
      lastScrollTopRef.current = chatScrollRef.current.scrollTop;
    }
    if (workspaceDetailsTimerRef.current !== null) {
      clearTimeout(workspaceDetailsTimerRef.current);
    }
    // Safety fallback in case animation is somehow abruptly interrupted
    const generation = conversationGenerationRef.current;
    workspaceDetailsTimerRef.current = setTimeout(() => {
      workspaceDetailsTimerRef.current = null;
      if (conversationGenerationRef.current !== generation) return;
      suppressAutoScrollRef.current = false;
      if (chatScrollRef.current) {
        prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
        lastScrollTopRef.current = chatScrollRef.current.scrollTop;
      }
      handleChatScroll();
    }, 450);
  }, [handleChatScroll]);

  const handleWorkspaceDetailsAfterToggle = useCallback(() => {
    if (workspaceDetailsTimerRef.current !== null) {
      clearTimeout(workspaceDetailsTimerRef.current);
      workspaceDetailsTimerRef.current = null;
    }
    suppressAutoScrollRef.current = false;
    if (chatScrollRef.current) {
      prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
      lastScrollTopRef.current = chatScrollRef.current.scrollTop;
    }
    handleChatScroll();
  }, [handleChatScroll]);

  // Ensure scroll button visibility is evaluated immediately on render and on size changes
  useLayoutEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;

    handleChatScroll(); // initial check

    const observer = new ResizeObserver(() => {
      const el = chatScrollRef.current;
      if (!el) return;

      const currentScrollHeight = el.scrollHeight;
      const viewport = { width: el.clientWidth, height: el.clientHeight };
      const previousViewport = prevViewportRef.current;
      const viewportResized = previousViewport !== null &&
        (previousViewport.width !== viewport.width || previousViewport.height !== viewport.height);
      prevViewportRef.current = viewport;
      const heightGrew = currentScrollHeight > prevScrollHeightRef.current;
      const heightShrankWhilePreparing = isPreparingConversationRef.current &&
        currentScrollHeight < prevScrollHeightRef.current - 2;
      prevScrollHeightRef.current = currentScrollHeight;

      if (suppressAutoScrollRef.current) return;

      // An edit/retry swapped the execution and the outgoing transcript's
      // unmount clamped scrollTop while the replacement was still loading.
      // Once the replacement has grown back enough to hold the reader's old
      // offset, restore it instead of leaving the conversation parked lower.
      const swap = executionSwapScrollRef.current;
      if (swap.pending !== null && isUserScrolledUpRef.current &&
          currentScrollHeight >= swap.pending + el.clientHeight) {
        el.scrollTop = swap.pending;
        swap.pending = null;
        lastScrollTopRef.current = el.scrollTop;
        prevScrollHeightRef.current = currentScrollHeight;
        el.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
        handleChatScroll();
        return;
      }

      // Keep the newest output visible while content arrives. This includes the
      // initial preparation window: returning early there left a freshly opened
      // history stuck at the top until the user scrolled manually. A viewport
      // resize re-wraps rows without changing scrollHeight, so a follower must
      // be re-pinned here as well; otherwise a tall streaming card can remain
      // anchored at its title after the conversation pane changes size.
      if ((heightGrew || heightShrankWhilePreparing || viewportResized) && !latestScrollRef.current &&
          (shouldFollowOutput() || isScrollingToBottomRef.current)) {
        el.scrollTop = currentScrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      } else if (!isUserScrolledUpRef.current && !latestScrollRef.current) {
        lastScrollTopRef.current = el.scrollTop;
      }
      handleChatScroll();
    });

    const observedChildren = new Set<Element>();
    const syncChildren = () => {
      for (const child of observedChildren) {
        if (child.parentElement !== el) {
          observer.unobserve(child);
          observedChildren.delete(child);
        }
      }
      for (const child of Array.from(el.children)) {
        if (!observedChildren.has(child)) {
          observer.observe(child);
          observedChildren.add(child);
        }
      }
    };
    observer.observe(el);
    syncChildren();
    const childObserver = new MutationObserver(syncChildren);
    childObserver.observe(el, { childList: true });

    return () => {
      childObserver.disconnect();
      observer.disconnect();
    };
  }, [handleChatScroll, conversationViewKey, shouldFollowOutput]);

  // Auto-scroll to bottom when new messages or streaming content arrives
  useLayoutEffect(() => {
    if (!latestScrollRef.current && shouldFollowOutput() && !suppressAutoScrollRef.current && chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
      lastScrollTopRef.current = chatScrollRef.current.scrollTop;
    }
  }, [
    effectiveMessages,
    plannerStream.plannerText,
    plannerStream.items,
    plannerStream.plannerThinking,
    isPlanning,
    isUnrunNode,
    shouldFollowOutput,
    execution?.id,
    execution?.status,
    execution?.outputBytes,
    execution?.output,
    state.publication?.status,
    state.phase,
    showExecutionOverview,
  ]);

  const isFollowingLayout = useStableCallback(() => shouldFollowOutput() && !userScrolledAwayRef.current && !historyReadingRef.current);
  const recordPosition = useCallback((scroll: HTMLElement) => {
    lastScrollTopRef.current = scroll.scrollTop;
    prevScrollHeightRef.current = scroll.scrollHeight;
  }, []);
  const { conversationPaneRef, captureInstantPaneAnchor } = useConversationPaneReflow({
    ...layout, conversationViewKey, chatScrollRef, isFollowingLayout, recordPosition,
  });

  const prevMsgCountRef = useRef(effectiveMessages.length);
  useEffect(() => {
    if (effectiveMessages.length > prevMsgCountRef.current) {
      prevMsgCountRef.current = effectiveMessages.length;
      if (!latestScrollRef.current && !suppressAutoScrollRef.current && shouldFollowOutput() && chatScrollRef.current) {
        chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
        lastScrollTopRef.current = chatScrollRef.current.scrollTop;
        prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
      }
    } else {
      prevMsgCountRef.current = effectiveMessages.length;
    }
  }, [effectiveMessages.length, shouldFollowOutput]);

  const updatePlannerRestoredScroll = useStableCallback((scrollTop: number | null) => {
    const saved = conversationScrollStateRef.current.get(conversationViewKey);
    if (!saved?.isUserScrolledUp) return;
    if (scrollTop !== null) saved.scrollTop = scrollTop;
    // This anchor belongs only to the current remount. A later revision must
    // not restore the old position after the reader has moved elsewhere.
    delete saved.anchor;
  });

  const syncViewScroll = useCallback((key: string) => {
    const el = chatScrollRef.current;
    if (!el) return;
    const resolved = resolveViewScroll(conversationScrollStateRef.current.get(key), el.scrollHeight);
    if (isUnrunNode) {
      el.scrollTop = 0;
    } else if (resolved.restoreSaved) {
      el.scrollTop = resolved.scrollTop;
    } else if (shouldFollowOutput()) {
      el.scrollTop = el.scrollHeight;
    }
    lastScrollTopRef.current = el.scrollTop;
    prevScrollHeightRef.current = el.scrollHeight;
  }, [isUnrunNode, shouldFollowOutput]);

  // File-change reads run independently and must not hold up the transcript.
  const revealConversation = useCallback(() => {
    const key = conversationViewKey;
    const generation = conversationGenerationRef.current;
    if (activeConversationViewRef.current !== key) return;
    if ((revealChatFrameRef.current !== null || revealImagesCleanupRef.current !== null) &&
      revealingGenerationRef.current === generation) return;
    if (revealChatFrameRef.current !== null) cancelAnimationFrame(revealChatFrameRef.current);
    revealImagesCleanupRef.current?.();
    revealImagesCleanupRef.current = null;
    revealingGenerationRef.current = generation;
    const commitReveal = () => {
      revealChatFrameRef.current = null;
      revealImagesCleanupRef.current?.();
      revealImagesCleanupRef.current = null;
      revealingGenerationRef.current = -1;
      if (activeConversationViewRef.current !== key || conversationGenerationRef.current !== generation) return;
      syncViewScroll(key);
      isPreparingConversationRef.current = false;
      suppressAutoScrollRef.current = false;
      setScrollBottomVisible(false);
      setReadyConversationKey(key);
    };
    // Let the transcript parse and measure its rows before the first visible frame.
    revealChatFrameRef.current = requestAnimationFrame(() => {
      revealChatFrameRef.current = null;
      if (activeConversationViewRef.current !== key || conversationGenerationRef.current !== generation) {
        revealingGenerationRef.current = -1;
        return;
      }
      syncViewScroll(key);
      const scroller = chatScrollRef.current;
      const waiting = waitForTranscriptImages(scroller, () => {
        revealImagesCleanupRef.current?.();
        revealImagesCleanupRef.current = null;
        if (activeConversationViewRef.current !== key || conversationGenerationRef.current !== generation) {
          revealChatFrameRef.current = null;
          revealingGenerationRef.current = -1;
          return;
        }
        syncViewScroll(key);
        revealChatFrameRef.current = requestAnimationFrame(() => {
          if (activeConversationViewRef.current !== key || conversationGenerationRef.current !== generation) {
            revealChatFrameRef.current = null;
            revealingGenerationRef.current = -1;
            return;
          }
          syncViewScroll(key);
          commitReveal();
        });
      }, cleanup => { revealImagesCleanupRef.current = cleanup; });
      if (!waiting) revealChatFrameRef.current = requestAnimationFrame(commitReveal);
    });
  }, [conversationViewKey, syncViewScroll, setScrollBottomVisible]);

  const savedPlannerViewKey = JSON.stringify([conversationViewKey, conversationGenerationRef.current, savedPlannerKey]);
  const foregroundExecutionId = foregroundExecution?.id;
  // An edit or retry swaps the foreground execution. The outgoing transcript
  // unmounts before the replacement loads, so the content briefly collapses and
  // the browser clamps scrollTop away from the reader's position. Capture the
  // last scroll event, not the last render: the reader may have moved while
  // waiting for the receipt. Child layout effects can already see the clamp.
  const swap = executionSwapScrollRef.current;
  if (swap.execId !== foregroundExecutionId) {
    swap.pending = swap.execId !== undefined && isUserScrolledUpRef.current && !isPreparingConversationRef.current
      ? lastScrollTopRef.current : null;
    swap.execId = foregroundExecutionId;
  }
  // Re-entering the same view must not reuse readiness if an intervening read stalled.
  const foregroundExecutionKey = JSON.stringify([conversationViewKey, conversationGenerationRef.current, foregroundExecutionId]);
  const foregroundExecutionReady = readyForegroundExecution === foregroundExecutionKey;
  const waitingForForeground = !!foregroundExecutionId && !foregroundExecutionReady &&
    !(hasSelectedNode && showExecutionRecords && collapsedAttemptIds.has(foregroundExecutionId));
  const [executionRevealFallbackKey, setExecutionRevealFallbackKey] = useState("");
  const revealTimedOut = executionRevealFallbackKey === foregroundExecutionKey;
  const allowDeferredHistory = !waitingForForeground || revealTimedOut;
  // Share one deadline between the newest record and visible older records.
  // A stalled newest read must not prevent older ones from ever activating.
  const waitingForHistory = !!foregroundExecutionId && (!isConversationReady || waitingForForeground);
  useEffect(() => {
    if (!waitingForHistory) return;
    const timer = setTimeout(() => setExecutionRevealFallbackKey(foregroundExecutionKey), TRANSCRIPT_REVEAL_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [waitingForHistory, foregroundExecutionKey]);
  const handleExecutionOutputReady = useCallback((execId: string) => {
    // Position the newest transcript before observing earlier records.
    if (execId === foregroundExecutionId) {
      syncViewScroll(conversationViewKey);
      setReadyForegroundExecution(foregroundExecutionKey);
    }
  }, [foregroundExecutionId, foregroundExecutionKey, conversationViewKey, syncViewScroll]);

  useLayoutEffect(() => {
    const el = chatScrollRef.current;
    if (!el) {
      // The create-node form has no conversation element. Mark the old one as
      // unmounted so a return to the same Planner still prepares a fresh view.
      prevViewKeyRef.current = conversationViewKey;
      setReadyConversationKey("");
      return;
    }

    const isNewView = prevViewKeyRef.current !== conversationViewKey;
    prevViewKeyRef.current = conversationViewKey;

    if (isNewView) {
      stopLatestScroll();
      suppressAutoScrollRef.current = false;
      isPreparingConversationRef.current = true;
      isScrollingToBottomRef.current = false;

      const resolved = resolveViewScroll(conversationScrollStateRef.current.get(conversationViewKey), el.scrollHeight);
      setUserScrolledUp(resolved.isUserScrolledUp);
      el.scrollTop = isUnrunNode ? 0 : resolved.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      prevScrollHeightRef.current = el.scrollHeight;
      setScrollBottomVisible(false);

      if (resetChatScrollFrameRef.current !== null) {
        cancelAnimationFrame(resetChatScrollFrameRef.current);
      }
      resetChatScrollFrameRef.current = requestAnimationFrame(() => {
        resetChatScrollFrameRef.current = null;
        syncViewScroll(conversationViewKey);
      });
    }

    // Planner revisions share one history window. Settled execution views also
    // wait briefly (bounded by executionRevealFallbackKey) so the transcript
    // and footer ("工作区与会话信息" / "文件变更") fade in together as one
    // layer instead of flashing the footer above a loading spinner first.
    const needsPlanner = !hasSelectedNode && routeType !== "serial" && savedPlannerCount > 0 && useSavedPlanner;
    const plannerReadyForView = readySavedPlannerViewKey === savedPlannerViewKey || extendsReadyPlannerHistory;
    const executionReady = foregroundExecution?.status === "running" || allowDeferredHistory;
    if (readyConversationKey === conversationViewKey || (needsPlanner && !plannerReadyForView) || !executionReady) return;
    syncViewScroll(conversationViewKey);
    if (foregroundExecutionId && !revealTimedOut && hasPendingVisibleHistory(el, foregroundExecutionId, loadingExecutionIds)) return;
    revealConversation();
  }, [
    conversationViewKey,
    isUnrunNode,
    readyConversationKey,
    hasSelectedNode,
    routeType,
    savedPlannerCount,
    savedPlannerKey,
    savedPlannerViewKey,
    readySavedPlannerViewKey,
    extendsReadyPlannerHistory,
    useSavedPlanner,
    foregroundExecutionId,
    foregroundExecution?.status,
    allowDeferredHistory,
    revealTimedOut,
    loadingExecutionIds,
    revealConversation,
    syncViewScroll,
    stopLatestScroll,
    setScrollBottomVisible,
    setUserScrolledUp,
  ]);

  const [cardsTransition, setCardsTransition] = useState<CardsTransitionPhase>("idle");
  const cardsTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCardsExpandSeqRef = useRef(0);
  const cardsSuppressingScrollRef = useRef(false);
  const releaseCardsScrollSuppression = useCallback((syncScrollState = true) => {
    if (!cardsSuppressingScrollRef.current) return;
    cardsSuppressingScrollRef.current = false;
    suppressAutoScrollRef.current = false;
    if (syncScrollState && chatScrollRef.current) {
      lastScrollTopRef.current = chatScrollRef.current.scrollTop;
      prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
      handleChatScroll();
    }
  }, [handleChatScroll]);
  const clearCardsTransition = useCallback(() => {
    pendingCardsExpandSeqRef.current += 1;
    if (cardsTransitionTimerRef.current !== null) {
      clearTimeout(cardsTransitionTimerRef.current);
      cardsTransitionTimerRef.current = null;
    }
    cancelCardsTransitionAnchor();
    releaseCardsScrollSuppression(false);
    setCardsTransition("idle");
  }, [releaseCardsScrollSuppression]);
  useEffect(() => {
    clearCardsTransition();
    return () => {
      pendingCardsExpandSeqRef.current += 1;
      if (cardsTransitionTimerRef.current !== null) {
        clearTimeout(cardsTransitionTimerRef.current);
        cardsTransitionTimerRef.current = null;
      }
      cancelCardsTransitionAnchor();
      if (cardsSuppressingScrollRef.current) {
        cardsSuppressingScrollRef.current = false;
        suppressAutoScrollRef.current = false;
      }
    };
  }, [conversationViewKey, clearCardsTransition]);
  useLayoutEffect(() => {
    if (cardsTransition === "idle") {
      finishCardsTransitionAnchor();
      releaseCardsScrollSuppression(true);
    }
  }, [cardsTransition, releaseCardsScrollSuppression]);
  const effectiveCardsCollapsed = cardsCollapsed || cardsTransition === "expanding";
  const toggleCardsCollapsed = useCallback((event?: React.MouseEvent<HTMLButtonElement>) => {
    const clickedTrigger = event?.currentTarget ?? null;
    const nextCollapsed = !cardsCollapsed;
    const seq = ++pendingCardsExpandSeqRef.current;

    const commitToggle = () => {
      if (pendingCardsExpandSeqRef.current !== seq) return;
      const el = chatScrollRef.current;
      const triggerEl = (clickedTrigger && clickedTrigger.isConnected ? clickedTrigger : null)
        ?? el?.querySelector<HTMLElement>('[data-testid="collapse-cards-trigger"]') ?? null;
      // Check at commit, after any live prefetch. Never refocus the composer
      // or override a focus change made while waiting for the cards.
      const focused = el?.ownerDocument.activeElement;
      if (focused && el?.contains(focused) &&
          focused.closest(".activity-summary-row, .tool-call-card, .thinking-card, .compacted-card, .transcript-notice-card")) {
        triggerEl?.focus({ preventScroll: true });
      }
      const readingRow = el && visibleReadingRow(el);
      const distanceFromBottom = el ? remainingScroll(el) : 0;
      const pinToBottom = !readingRow && (distanceFromBottom <= 4
        || (shouldFollowOutput() && !userScrolledAwayRef.current && !historyReadingRef.current));
      if (el) {
        if (pinToBottom) {
          setUserScrolledUp(false);
        } else {
          userScrolledAwayRef.current = true;
          setUserScrolledUp(true);
        }
      }
      if (cardsTransitionTimerRef.current !== null) {
        clearTimeout(cardsTransitionTimerRef.current);
        cardsTransitionTimerRef.current = null;
      }
      // Cancel any in-flight single-card (e.g. CoT) expand observer/timer so
      // it cannot clear scroll suppression or rewrite scrollTop mid-transition.
      expandedCardObserverRef.current?.disconnect();
      expandedCardObserverRef.current = null;
      if (expandedCardTimerRef.current !== null) {
        clearTimeout(expandedCardTimerRef.current);
        expandedCardTimerRef.current = null;
      }
      // Even an instant swap needs the footer (or selected message) as its
      // anchor. Don't mistake its scroll correction for a return to Latest.
      suppressAutoScrollRef.current = true;
      cardsSuppressingScrollRef.current = true;
      const release = () => releaseCardsScrollSuppression(true);
      const finish = () => {
        if (reduceMotion) {
          // No phase change to trigger the idle layout effect.
          finishCardsTransitionAnchor();
          release();
          return;
        }
        if (cardsTransitionTimerRef.current !== null) {
          clearTimeout(cardsTransitionTimerRef.current);
          cardsTransitionTimerRef.current = null;
        }
        setCardsTransition("idle");
      };
      beginCardsTransitionAnchor(el, triggerEl, pinToBottom, finish, release, readingRow);
      if (reduceMotion) {
        setCardsTransition("idle");
      } else {
        setCardsTransition(nextCollapsed ? "collapsing" : "expanding");
        cardsTransitionTimerRef.current = setTimeout(finish, CARDS_TRANSITION_MAX_DURATION_MS + 400);
      }
      setCollapseCards(nextCollapsed);
    };

    if (!nextCollapsed) {
      const prepare = prepareLiveCardsExpand();
      if (prepare) {
        void prepare.then(commitToggle);
        return;
      }
    }
    commitToggle();
  }, [cardsCollapsed, reduceMotion, releaseCardsScrollSuppression, setUserScrolledUp, shouldFollowOutput]);

  return {
    loadingExecutionIds, followSubmittedMessage, prepareEditFollow, conversationPaneRef, captureInstantPaneAnchor, wasLivePlanning, toggleCardsCollapsed,
    conversation: {
      chatScrollRef, handleChatScroll, conversationRevealStyle, isConversationReady, initialFillPending, isUserScrolledUpRef,
      allowDeferredHistory, handleExpandableContentChange, handleExecutionOutputReady, handleExecutionLoadingChange,
      effectiveCardsCollapsed, cardsTransition, handleWorkspaceDetailsBeforeToggle, handleWorkspaceDetailsAfterToggle,
      scrollBottomBtnRef, scrollToBottom,
    },
    node: { foregroundExecutionId, foregroundExecutionReady, collapsedAttemptIds, openedAttemptIds, isAttemptExpanded, handleToggleAttempt },
    main: { plannerRowHeightsRef, conversationScrollStateRef, updatePlannerRestoredScroll,
      setPlannerHistoryLoading, savedPlannerViewKey, failureNoticeRef },
  };
}
