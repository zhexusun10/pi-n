import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ConversationReader } from "../../../services/conversationReader";
import { distanceFromBottom as remainingScroll } from "../../../services/conversationScroll";
import { ScrollOperation } from "../../../services/scrollLifecycle";
import { setCollapseCards } from "../../../services/displayPreferences";
import {
  beginCardsTransitionAnchor, cancelCardsTransitionAnchor, finishCardsTransitionAnchor,
  prepareLiveCardsExpand, CARDS_TRANSITION_MAX_DURATION_MS, type CardsTransitionPhase,
} from "../../activity-summary/transitionCoordinator";
import { visibleReadingRow } from "./useConversationGestures";

export function useCardsTransition(reader: ConversationReader, cardsCollapsed: boolean, reduceMotion: boolean | null) {
  const scrollLifecycle = reader.lifecycle;
  const [cardsTransition, setCardsTransition] = useState<CardsTransitionPhase>("idle");
  // A slow prefetch, the visual transition and its position can end at
  // different times. A reader may release the anchor while cards keep moving.
  const cardsPreparationRef = useRef<ScrollOperation | null>(null);
  const cardsAnimationRef = useRef<ScrollOperation | null>(null);
  const cardsScrollRef = useRef<ScrollOperation | null>(null);
  useLayoutEffect(() => {
    setCardsTransition("idle");
    return () => {
      cardsPreparationRef.current?.end("dispose");
      cardsAnimationRef.current?.end("dispose");
      cancelCardsTransitionAnchor();
    };
  }, [scrollLifecycle]);
  useLayoutEffect(() => {
    if (cardsTransition === "idle") {
      finishCardsTransitionAnchor();
      cardsScrollRef.current?.end();
    }
  }, [cardsTransition]);
  const effectiveCardsCollapsed = cardsCollapsed || cardsTransition === "expanding";
  const toggleCardsCollapsed = useCallback((event?: React.MouseEvent<HTMLButtonElement>) => {
    const clickedTrigger = event?.currentTarget ?? null;
    const nextCollapsed = !cardsCollapsed;
    cardsPreparationRef.current?.end("replaced");
    const preparation = cardsPreparationRef.current = new ScrollOperation();

    const commitToggle = preparation.guard(() => {
      preparation.end();
      if (scrollLifecycle.owner === "latest") {
        // A prefetch can settle after a newer Latest request. Apply the
        // preference without replacing its in-flight animation.
        setCollapseCards(nextCollapsed);
        return;
      }
      const el = reader.scrollRef.current;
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
        || reader.followsLayout());
      if (el) {
        if (pinToBottom) reader.setReading(false);
        else reader.holdPosition(false);
      }
      cardsAnimationRef.current?.end("replaced");
      const animation = cardsAnimationRef.current = new ScrollOperation();
      const operation = cardsScrollRef.current = scrollLifecycle.begin("cards");
      operation.onEnd(reason => {
        if (reason !== "settled" || !el || reader.scrollRef.current !== el) return;
        reader.recordPosition(el);
        reader.onScroll();
      });
      const release = () => operation.end();
      const finish = animation.guard(() => {
        animation.end();
        if (reduceMotion) {
          // No phase change to trigger the idle layout effect.
          finishCardsTransitionAnchor();
          release();
        } else {
          setCardsTransition("idle");
        }
      });
      beginCardsTransitionAnchor(el, triggerEl, pinToBottom, finish, release, readingRow);
      if (reduceMotion) {
        setCardsTransition("idle");
      } else {
        setCardsTransition(nextCollapsed ? "collapsing" : "expanding");
        animation.timeout(finish, CARDS_TRANSITION_MAX_DURATION_MS + 400);
      }
      setCollapseCards(nextCollapsed);
    });

    if (!nextCollapsed) {
      const prepare = prepareLiveCardsExpand();
      if (prepare) {
        void prepare.then(commitToggle);
        return;
      }
    }
    commitToggle();
  }, [cardsCollapsed, reduceMotion, reader, scrollLifecycle]);

  return { cardsTransition, effectiveCardsCollapsed, toggleCardsCollapsed };
}
