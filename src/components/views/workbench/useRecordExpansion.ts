import React, { useState, useEffect, useCallback } from "react";
import { Execution } from "../../../types";
import { type ConversationExecution } from "../../../services/conversationBranch";
import { calculateExpandedCardScrollDelta, distanceFromBottom } from "../../../services/conversationScroll";
import type { ConversationScrollLifecycle } from "../../../services/scrollLifecycle";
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
  scrollLifecycle: ConversationScrollLifecycle;
  resumeFollow: () => void;
  userScrolledAwayRef: React.RefObject<boolean>;
  userGestureUpRef: React.RefObject<boolean>;
  lastScrollTopRef: React.RefObject<number>;
  prevScrollHeightRef: React.RefObject<number>;
}

export function useRecordExpansion({
  selected, runId, handleChatScroll, setUserScrolledUp,
  shouldFollowOutput, chatScrollRef, scrollLifecycle, resumeFollow,
  userScrolledAwayRef, userGestureUpRef, lastScrollTopRef, prevScrollHeightRef,
}: RecordExpansionOptions) {
  const [collapsedAttemptIds, setCollapsedAttemptIds] = useState<Set<string>>(new Set());
  const [openedAttemptIds, setOpenedAttemptIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setCollapsedAttemptIds(new Set());
    setOpenedAttemptIds(new Set());
  }, [selected, runId]);

  const handleExpandableContentChange = useCallback((expanded?: boolean, card?: HTMLElement) => {
    // A rapid reversal inherits the previous reveal's final follow state.
    const operation = scrollLifecycle.begin("card");
    const isActivitySummary = Boolean(card?.classList.contains("activity-summary-row"));
    const insideActivitySummary = isActivitySummary || Boolean(card?.closest(".activity-summary-row"));
    // Expanding a collapsed card summary strip must always open strictly downward
    // from its clicked header position instead of pinning to the bottom or shifting
    // the strip upward. A single card opened at Latest follows its own growth.
    const wasFollowing = shouldFollowOutput();
    const followOutput = !insideActivitySummary && wasFollowing;
    if (insideActivitySummary && expanded && !wasFollowing) {
      userScrolledAwayRef.current = true;
      userGestureUpRef.current = true;
    }
    // The virtualizer pins followers independently of the viewport's scroll
    // suppression. Give an opening card sole ownership until the reveal ends.
    if (!followOutput || (expanded && card)) setUserScrolledUp(true);
    // Bottom following stays paused until the last frame or a reader takes over.
    const finishResize = operation.guard(() => {
      operation.end();
      const scroll = chatScrollRef.current;
      if (scroll) {
        if (followOutput && shouldFollowOutput()) {
          scroll.scrollTop = scroll.scrollHeight;
        }
        lastScrollTopRef.current = scroll.scrollTop;
        prevScrollHeightRef.current = scroll.scrollHeight;
      }
      handleChatScroll();
    });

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
      const reveal = operation.guard(() => {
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
      });
      if (!isActivitySummary) {
        operation.observeResize(reveal, card, followOutput ? scrollContent : null,
          chatScrollRef.current?.parentElement?.querySelector(".pane-bottom-chat"));
      }
      const finishExpansion = () => {
        reveal();
        finishResize();
      };
      // Readers above Latest still get the full window for async hydration.
      operation.timeout(finishExpansion, 400);
      const onCardBodyFrame = (event: Event) => {
        if (wasFollowing && event instanceof CustomEvent && event.detail?.expanded) finishExpansion();
        else reveal();
      };
      card.addEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
      operation.onEnd(reason => {
        card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, onCardBodyFrame);
        if (reason !== "settled" && reason !== "replaced") return;
        const scroll = chatScrollRef.current;
        if (!wasFollowing || !scroll) return;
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
      });
    } else {
      // During collapse, remain bottom-pinned while the card's height shrinks
      // and while any concurrent streaming sibling grows below it.
      // Auto-scroll is suppressed for the animation, so without this local
      // observer the shrinking or streaming content can briefly jitter below
      // the last transcript row. A deliberate upward gesture still takes over.
      const scroll = chatScrollRef.current;
      if (card && followOutput && scroll) {
        const pinCollapseBottom = operation.guard(() => {
          if (!shouldFollowOutput()) return;
          const prevTop = scroll.scrollTop;
          scroll.scrollTop = scroll.scrollHeight;
          lastScrollTopRef.current = scroll.scrollTop;
          prevScrollHeightRef.current = scroll.scrollHeight;
          if (scroll.scrollTop !== prevTop) scroll.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
        });
        operation.observeResize(pinCollapseBottom, card, scroll.firstElementChild);
        card.addEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, pinCollapseBottom);
        operation.onEnd(() => card.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, pinCollapseBottom));
      }
      operation.timeout(finishResize, isActivitySummary ? SUMMARY_DISCLOSURE_DURATION_MS + 100 : 300);
    }
  }, [handleChatScroll, setUserScrolledUp, shouldFollowOutput, scrollLifecycle]);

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

    if (willExpand) setOpenedAttemptIds(previous => new Set([...previous, execId]));
    const followLatest = willExpand && !hasExpandedBelow;
    if (followLatest) resumeFollow();
    else setUserScrolledUp(true);
    const operation = scrollLifecycle.begin("attempt", !followLatest);

    setCollapsedAttemptIds((prev) => {
      const next = new Set(prev);
      if (currentlyExpanded) next.add(execId);
      else next.delete(execId);
      return next;
    });

    const scroll = chatScrollRef.current;
    if (!scroll || !panelEl) {
      operation.end();
      return;
    }
    const follow = operation.guard(() => {
      if (!willExpand || !scroll.contains(panelEl)) return;
      const previousTop = scroll.scrollTop;
      if (followLatest) {
        scroll.scrollTop = scroll.scrollHeight;
      } else {
        const delta = panelEl.getBoundingClientRect().bottom - getConversationViewport(scroll).bottom + 16;
        const step = scrollPixelStep();
        if (delta > 0.5) scroll.scrollTop += Math.ceil(delta / step) * step;
      }
      lastScrollTopRef.current = scroll.scrollTop;
      if (scroll.scrollTop !== previousTop) scroll.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
    });
    if (willExpand) {
      follow();
      operation.observeResize(follow, panelEl);
    }
    // Both historical and latest attempts must release their scroll lock.
    // A gesture cancels the observer and final measurement together.
    operation.timeout(() => {
      follow();
      operation.end();
      prevScrollHeightRef.current = scroll.scrollHeight;
      handleChatScroll();
    }, willExpand ? 600 : 260);
  }, [isAttemptExpanded, handleChatScroll, resumeFollow, scrollLifecycle, setUserScrolledUp]);

  return { collapsedAttemptIds, openedAttemptIds, handleExpandableContentChange, handleToggleAttempt, isAttemptExpanded };
}
