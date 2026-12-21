import React, { useState, useEffect, useCallback, useRef } from "react";
import { Execution } from "../../../types";
import { type ConversationExecution } from "../../../services/conversationBranch";
import { calculateExpandedCardScrollDelta, distanceFromBottom } from "../../../services/conversationScroll";
import { scrollPixelStep } from "../../../services/pixelQuantization";
import { TRANSCRIPT_SCROLL_ADJUSTED_EVENT } from "../../../services/transcriptScroll";
import { SUMMARY_DISCLOSURE_DURATION_MS } from "../../ActivitySummaryRow";
import { getConversationViewport } from "../../AnimatedDisclosure";
import { COLLAPSIBLE_BODY_FRAME_EVENT } from "../../CollapsibleCardBody";

function isDefaultAttemptExpanded(execution: Execution, latestId: string | undefined): boolean {
  return execution.id === latestId || execution.status === "running" ||
    execution.status === "completed" || execution.status === "success";
}

interface RecordExpansionOptions {
  selected: string;
  runId: string;
  handleChatScroll: () => void;
  setUserScrolledUp: (scrolled: boolean) => void;
  shouldFollowOutput: () => boolean;
  chatScrollRef: React.RefObject<HTMLDivElement | null>;
  suppressAutoScrollRef: React.RefObject<boolean>;
  expandedCardTimerRef: React.RefObject<ReturnType<typeof setTimeout> | null>;
  expandedCardObserverRef: React.RefObject<ResizeObserver | null>;
  conversationGenerationRef: React.RefObject<number>;
  userScrolledAwayRef: React.RefObject<boolean>;
  userGestureUpRef: React.RefObject<boolean>;
  lastScrollTopRef: React.RefObject<number>;
  prevScrollHeightRef: React.RefObject<number>;
}

export function useRecordExpansion({
  selected, runId, handleChatScroll, setUserScrolledUp,
  shouldFollowOutput, chatScrollRef, suppressAutoScrollRef, expandedCardTimerRef, expandedCardObserverRef,
  conversationGenerationRef, userScrolledAwayRef, userGestureUpRef, lastScrollTopRef, prevScrollHeightRef,
}: RecordExpansionOptions) {
  const [collapsedAttemptIds, setCollapsedAttemptIds] = useState<Set<string>>(new Set());
  const [openedAttemptIds, setOpenedAttemptIds] = useState<ReadonlySet<string>>(() => new Set());
  const cardFrameCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cardFrameCleanupRef.current?.();
    cardFrameCleanupRef.current = null;
  }, []);
  useEffect(() => {
    setCollapsedAttemptIds(new Set());
    setOpenedAttemptIds(new Set());
  }, [selected, runId]);

  const handleExpandableContentChange = useCallback((expanded?: boolean, card?: HTMLElement) => {
    // A rapid reversal inherits the previous reveal's final follow state.
    cardFrameCleanupRef.current?.();
    cardFrameCleanupRef.current = null;
    const isActivitySummary = Boolean(card?.classList.contains("activity-summary-row"));
    const insideActivitySummary = isActivitySummary || Boolean(card?.closest(".activity-summary-row"));
    // Expanding a collapsed card summary strip must always open strictly downward
    // from its clicked header position instead of pinning to the bottom or shifting
    // the strip upward. A single card opened at Latest follows its own growth.
    const wasFollowing = shouldFollowOutput();
    const followOutput = !insideActivitySummary && wasFollowing;
    suppressAutoScrollRef.current = true;
    if (insideActivitySummary && expanded && !wasFollowing) {
      userScrolledAwayRef.current = true;
      userGestureUpRef.current = true;
    }
    // The virtualizer pins followers independently of the viewport's scroll
    // suppression. Give an opening card sole ownership until the reveal ends.
    if (!followOutput || (expanded && card)) setUserScrolledUp(true);
    expandedCardObserverRef.current?.disconnect();
    expandedCardObserverRef.current = null;
    if (expandedCardTimerRef.current !== null) clearTimeout(expandedCardTimerRef.current);
    // Keep automatic bottom following paused for the full animation; resuming
    // after two frames would fight the reveal and push the header offscreen.
    const generation = conversationGenerationRef.current;
    const finishResize = () => {
      if (conversationGenerationRef.current !== generation) return;
      const scroll = chatScrollRef.current;
      if (scroll) {
        if (followOutput && shouldFollowOutput()) {
          scroll.scrollTop = scroll.scrollHeight;
        }
        lastScrollTopRef.current = scroll.scrollTop;
        prevScrollHeightRef.current = scroll.scrollHeight;
      }
      suppressAutoScrollRef.current = false;
      handleChatScroll();
    };

    // Follow the card during its opening animation without pulling a tall
    // card's already-visible header to the top of a short conversation pane.
    if (expanded && card) {
      const scrollContent = chatScrollRef.current?.firstElementChild;
      // Measure the layout box, not a new card's entrance translateY.
      const anchor = card.closest(".card-reveal") ?? card;
      const heightBelowCard = () => scrollContent
        ? scrollContent.getBoundingClientRect().bottom - anchor.getBoundingClientRect().bottom : 0;
      const initialTailHeight = followOutput ? heightBelowCard() : 0;
      const growthBelowCard = () => Math.max(0, heightBelowCard() - initialTailHeight);
      let revealTop = chatScrollRef.current?.scrollTop ?? 0;
      let previousCardHeight = !followOutput && card.matches(".thinking-card, .tool-call-card.codemode")
        ? card.getBoundingClientRect().height : undefined;
      const advance = (scroll: HTMLElement, delta: number) => {
        if (delta <= 0.5) return;
        const prevTop = scroll.scrollTop;
        scroll.scrollTop += delta;
        revealTop = scroll.scrollTop;
        lastScrollTopRef.current = revealTop;
        prevScrollHeightRef.current = scroll.scrollHeight;
        if (revealTop !== prevTop) scroll.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
      };
      const reveal = () => {
        // A summary always opens downward from its clicked header.
        if (isActivitySummary) return;
        const scroll = chatScrollRef.current;
        if (!scroll || !scroll.contains(card)) return;
        if (followOutput) {
          if (userScrolledAwayRef.current) return;
          // Leave any new rows below the card out of the bottom pin, even
          // when a sibling enters on the same frame as the body grows.
          advance(scroll, distanceFromBottom(scroll) - growthBelowCard());
          return;
        }
        // A reader who started above Latest is already not following. If
        // they scroll back past our last reveal, don't undo it on the next
        // animation frame (or the final measurement after the transition).
        if (scroll.scrollTop < revealTop - 1) return;
        const viewport = getConversationViewport(scroll);
        const header = card.querySelector<HTMLElement>("[aria-expanded]") ?? card;
        const headerBounds = header.getBoundingClientRect();
        const cardBounds = card.getBoundingClientRect();
        const previousHeight = previousCardHeight;
        if (previousHeight !== undefined) previousCardHeight = cardBounds.height;
        // Check the full target height first so a card that will end up taller
        // than the viewport never scrolls partway while it briefly looks short
        // enough. Once we know the full card fits, reveal against the live
        // growing `cardBounds` instead of jumping to the unrendered future
        // height (which caused a two-stage upward jump before expansion and
        // again when async card hydration increased `body.offsetHeight`).
        const body = card.querySelector<HTMLElement>(
          ".thinking-card-body, .tool-call-body, .compacted-card-body, .transcript-error-details, .transcript-notice-body",
        );
        const targetHeight = body
          ? Math.max(cardBounds.height, headerBounds.height + body.offsetHeight + (card.offsetHeight - card.clientHeight))
          : cardBounds.height;
        const targetDelta = calculateExpandedCardScrollDelta(
          true, headerBounds,
          { top: cardBounds.top, bottom: cardBounds.top + targetHeight },
          viewport.top, viewport.bottom,
        );
        if (targetDelta <= 0.5) return;
        const liveDelta = calculateExpandedCardScrollDelta(
          true, headerBounds,
          cardBounds,
          viewport.top, viewport.bottom,
        );
        const step = scrollPixelStep();
        let delta = liveDelta > 0.5 ? Math.ceil(liveDelta / step) * step : 0;
        if (previousHeight !== undefined && targetHeight > previousHeight && cardBounds.height > previousHeight) {
          // Scroll by each frame's share of the remaining distance. Waiting
          // for the body to reach the composer starts scrolling mid-reveal.
          const growthShare = (cardBounds.height - previousHeight) / (targetHeight - previousHeight);
          delta = Math.max(delta, Math.round(targetDelta * growthShare / step) * step);
        }
        advance(scroll, delta);
      };
      const observer = isActivitySummary ? null : new ResizeObserver(reveal);
      observer?.observe(card);
      if (followOutput && scrollContent) observer?.observe(scrollContent);
      const composer = chatScrollRef.current?.parentElement?.querySelector(".pane-bottom-chat");
      if (composer) observer?.observe(composer);
      const finishExpansion = () => {
        reveal();
        cardFrameCleanupRef.current?.();
        cardFrameCleanupRef.current = null;
        observer?.disconnect();
        expandedCardObserverRef.current = null;
        clearTimeout(timer);
        expandedCardTimerRef.current = null;
        finishResize();
      };
      // Keep a fallback for a body that unmounts before its final frame.
      // Readers above Latest still get the full window for async hydration.
      const timer = setTimeout(finishExpansion, 400);
      expandedCardTimerRef.current = timer;
      expandedCardObserverRef.current = observer;
      const onCardBodyFrame = (event: Event) => {
        if (expandedCardTimerRef.current !== timer) {
          card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
          return;
        }
        if (wasFollowing && event instanceof CustomEvent && event.detail?.expanded) finishExpansion();
        else reveal();
      };
      card.addEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
      cardFrameCleanupRef.current = () => {
        card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
        const scroll = chatScrollRef.current;
        if (!wasFollowing || !scroll || expandedCardTimerRef.current !== timer) return;
        // A scroll gesture or explicit follow request takes precedence.
        if (userScrolledAwayRef.current || shouldFollowOutput()) return;
        // A short summary may have opened entirely within the viewport.
        // Only keep the reading anchor if it actually left Latest behind.
        if (!scroll.contains(anchor) || distanceFromBottom(scroll) <= 2 || (followOutput && growthBelowCard() <= 2)) {
          setUserScrolledUp(false);
        } else {
          // Preserve the clicked summary or the card that was still opening
          // when output arrived below it.
          userScrolledAwayRef.current = true;
          userGestureUpRef.current = true;
        }
      };
    } else {
      // During collapse, remain bottom-pinned while the card's height shrinks
      // and while any concurrent streaming sibling grows below it.
      // Auto-scroll is suppressed for the animation, so without this local
      // observer the shrinking or streaming content can briefly jitter below
      // the last transcript row. A deliberate upward gesture still takes over.
      const scroll = chatScrollRef.current;
      const pinCollapseBottom = () => {
        const currentScroll = chatScrollRef.current;
        if (!currentScroll || !shouldFollowOutput()) return;
        const prevTop = currentScroll.scrollTop;
        currentScroll.scrollTop = currentScroll.scrollHeight;
        lastScrollTopRef.current = currentScroll.scrollTop;
        prevScrollHeightRef.current = currentScroll.scrollHeight;
        if (currentScroll.scrollTop !== prevTop) {
          currentScroll.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
        }
      };
      const observer = card && followOutput && scroll ? new ResizeObserver(pinCollapseBottom) : null;
      if (observer && card) {
        observer.observe(card);
        if (scroll?.firstElementChild) observer.observe(scroll.firstElementChild);
        const onCardBodyFrame = () => {
          if (expandedCardObserverRef.current !== observer) {
            card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
            return;
          }
          pinCollapseBottom();
        };
        card.addEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
        cardFrameCleanupRef.current = () => {
          card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
        };
        expandedCardObserverRef.current = observer;
      }
      expandedCardTimerRef.current = setTimeout(() => {
        cardFrameCleanupRef.current?.();
        cardFrameCleanupRef.current = null;
        if (observer) {
          observer.disconnect();
          if (expandedCardObserverRef.current === observer) expandedCardObserverRef.current = null;
        }
        expandedCardTimerRef.current = null;
        finishResize();
      }, isActivitySummary ? SUMMARY_DISCLOSURE_DURATION_MS + 100 : 300);
    }
  }, [handleChatScroll, setUserScrolledUp, shouldFollowOutput]);

  const followExecutionExpansion = useCallback((panelEl: HTMLElement, hasExpandedBelow: boolean) => {
    if (expandedCardObserverRef.current) {
      expandedCardObserverRef.current.disconnect();
      expandedCardObserverRef.current = null;
    }
    if (expandedCardTimerRef.current !== null) {
      clearTimeout(expandedCardTimerRef.current);
      expandedCardTimerRef.current = null;
    }

    const scroll = chatScrollRef.current;
    if (!scroll) return;

    const follow = () => {
      const scrollEl = chatScrollRef.current;
      if (!scrollEl || !scrollEl.contains(panelEl)) return;

      if (!hasExpandedBelow) {
        // No expanded attempt below: follow all the way to bottom so the user sees the latest output
        scrollEl.scrollTop = scrollEl.scrollHeight;
        lastScrollTopRef.current = scrollEl.scrollTop;
      } else {
        // There is an expanded attempt below: reveal the bottom of this execution panel
        const viewport = getConversationViewport(scrollEl);
        const bounds = panelEl.getBoundingClientRect();
        const delta = bounds.bottom - viewport.bottom + 16;
        if (delta > 0.5) {
          const step = scrollPixelStep();
          scrollEl.scrollTop += Math.ceil(delta / step) * step;
          lastScrollTopRef.current = scrollEl.scrollTop;
        }
      }
    };

    // Follow immediately
    follow();

    // Observe size changes as transcript lines load and measure
    const observer = new ResizeObserver(() => {
      follow();
    });
    observer.observe(panelEl);
    expandedCardObserverRef.current = observer;

    // Keep following across the initial transcript load and settle
    expandedCardTimerRef.current = setTimeout(() => {
      follow();
      observer.disconnect();
      if (expandedCardObserverRef.current === observer) {
        expandedCardObserverRef.current = null;
      }
      expandedCardTimerRef.current = null;
      if (!hasExpandedBelow) {
        setUserScrolledUp(false);
        suppressAutoScrollRef.current = false;
      }
      handleChatScroll();
    }, 600);
  }, [handleChatScroll, setUserScrolledUp]);

  // Keep successful conversation turns visible, but do not mount readers for
  // old failed/stopped attempts until requested. Explicit choices win even as
  // an execution changes from newest to historical.
  const isAttemptExpanded = useCallback((exec: ConversationExecution, latestId: string | undefined) => {
    if (collapsedAttemptIds.has(exec.id)) return false;
    return exec.historyEndOffset !== undefined || openedAttemptIds.has(exec.id) || isDefaultAttemptExpanded(exec, latestId);
  }, [collapsedAttemptIds, openedAttemptIds]);

  const handleToggleAttempt = useCallback((exec: Execution, records: readonly Execution[], latestId: string | undefined, panelEl?: HTMLElement | null) => {
    const execId = exec.id;
    const currentlyExpanded = isAttemptExpanded(exec, latestId);
    const willExpand = !currentlyExpanded;

    const attemptIndex = records.findIndex(a => a.id === execId);
    const hasExpandedBelow = attemptIndex >= 0 && records.slice(attemptIndex + 1).some(a => isAttemptExpanded(a, latestId));

    if (willExpand) {
      setOpenedAttemptIds(previous => new Set([...previous, execId]));
      if (!hasExpandedBelow) {
        setUserScrolledUp(false);
        userGestureUpRef.current = false;
        suppressAutoScrollRef.current = false;
      } else {
        setUserScrolledUp(true);
        suppressAutoScrollRef.current = true;
      }
    } else {
      suppressAutoScrollRef.current = true;
      setUserScrolledUp(true);
    }

    setCollapsedAttemptIds((prev) => {
      const next = new Set(prev);
      if (currentlyExpanded) next.add(execId);
      else next.delete(execId);
      return next;
    });

    if (panelEl) {
      if (willExpand) {
        followExecutionExpansion(panelEl, hasExpandedBelow);
      } else {
        // On collapse, keep auto-scroll suppressed while shrinking so view doesn't jump
        expandedCardObserverRef.current?.disconnect();
        expandedCardObserverRef.current = null;
        if (expandedCardTimerRef.current !== null) clearTimeout(expandedCardTimerRef.current);
        expandedCardTimerRef.current = setTimeout(() => {
          if (chatScrollRef.current) {
            prevScrollHeightRef.current = chatScrollRef.current.scrollHeight;
          }
          suppressAutoScrollRef.current = false;
          expandedCardTimerRef.current = null;
          handleChatScroll();
        }, 260);
      }
    }
  }, [isAttemptExpanded, followExecutionExpansion, handleChatScroll]);

  return { collapsedAttemptIds, openedAttemptIds, handleExpandableContentChange, handleToggleAttempt, isAttemptExpanded };
}
